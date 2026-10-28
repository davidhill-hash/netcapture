// What the reports read of an HTML body: its title, its <meta> tags and its
// hidden fields, the places a page hands a value to its scripts and forms,
// as a CSRF token, which data flows look for (docs/export.md, Data flows).
//
// A hand-written tokenizer of tags, linear in the length of the body, with
// no regular expression that can backtrack: it finds each `<`, reads a
// tag's name and attributes, quoted or not, passes over comments,
// declarations and the text of script, style and textarea elements, and
// stops after LIMITS.tags tags or LIMITS.chars characters. Pure.

export const LIMITS = Object.freeze({ chars: 5_000_000, tags: 20_000, valueChars: 4096 });

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noscript', 'template', 'plaintext']);
const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', ndash: '\u2013', mdash: '\u2014', middot: '\u00b7', hellip: '\u2026',
  laquo: '\u00ab', raquo: '\u00bb', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', copy: '\u00a9', reg: '\u00ae', bull: '\u2022',
};

/** Character references decoded: the named ones titles use most, decimal and hex. */
export function decodeEntities(text) {
  if (!text.includes('&')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const amp = text.indexOf('&', i);
    if (amp === -1) break;
    out += text.slice(i, amp);
    const semi = text.indexOf(';', amp);
    const ref = semi !== -1 && semi - amp <= 10 ? text.slice(amp + 1, semi) : null;
    let ch = null;
    if (ref && ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) ch = String.fromCodePoint(code);
    } else if (ref && Object.hasOwn(NAMED, ref)) ch = NAMED[ref];
    if (ch === null) {
      out += '&';
      i = amp + 1;
    } else {
      out += ch;
      i = semi + 1;
    }
  }
  return out + text.slice(i);
}

const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const isNameEnd = (c) => isSpace(c) || c === 62 || c === 47 || c === 61;

/**
 * Each start tag of `text`, in order, as onTag(name, attrs, at): its name
 * in lower case, its attributes as an object with no prototype (names in
 * lower case, values decoded, the first of a name kept), and where it
 * ends. For a raw-text element (script, style, title, ...) `text` is what
 * it holds. Returns how many tags were read.
 */
export function scanTags(input, onTag) {
  const text = input.length > LIMITS.chars ? input.slice(0, LIMITS.chars) : input;
  const lower = text.toLowerCase();
  let i = 0;
  let tags = 0;
  while (i < text.length && tags < LIMITS.tags) {
    const lt = text.indexOf('<', i);
    if (lt === -1) break;
    const next = text.charCodeAt(lt + 1);
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      i = end === -1 ? text.length : end + 3;
      continue;
    }
    if (next === 33 || next === 63 || next === 47) {
      // A declaration, a processing instruction or an end tag.
      const end = text.indexOf('>', lt + 1);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (!((next >= 65 && next <= 90) || (next >= 97 && next <= 122))) {
      i = lt + 1;
      continue;
    }
    let j = lt + 1;
    while (j < text.length && !isNameEnd(text.charCodeAt(j))) j += 1;
    const name = lower.slice(lt + 1, j);
    const attrs = Object.create(null);
    // Attributes, until the tag's >.
    while (j < text.length) {
      while (j < text.length && (isSpace(text.charCodeAt(j)) || text.charCodeAt(j) === 47)) j += 1;
      if (j >= text.length || text.charCodeAt(j) === 62) break;
      const from = j;
      while (j < text.length && !isNameEnd(text.charCodeAt(j))) j += 1;
      if (j === from) j += 1;
      const attr = lower.slice(from, j);
      while (j < text.length && isSpace(text.charCodeAt(j))) j += 1;
      let value = '';
      if (text.charCodeAt(j) === 61) {
        j += 1;
        while (j < text.length && isSpace(text.charCodeAt(j))) j += 1;
        const quote = text.charCodeAt(j);
        if (quote === 34 || quote === 39) {
          const end = text.indexOf(quote === 34 ? '"' : "'", j + 1);
          const stop = end === -1 ? text.length : end;
          value = text.slice(j + 1, stop);
          j = stop + 1;
        } else {
          const from2 = j;
          while (j < text.length && !isSpace(text.charCodeAt(j)) && text.charCodeAt(j) !== 62) j += 1;
          value = text.slice(from2, j);
        }
      }
      if (attr && !Object.hasOwn(attrs, attr)) {
        Object.defineProperty(attrs, attr, { value: decodeEntities(value.length > LIMITS.valueChars ? value.slice(0, LIMITS.valueChars) : value), enumerable: true, writable: true, configurable: true });
      }
    }
    tags += 1;
    let at = Math.min(j + 1, text.length);
    let inner = null;
    if (RAW_TEXT.has(name)) {
      const close = lower.indexOf(`</${name}`, at);
      const end = close === -1 ? text.length : close;
      inner = text.slice(at, end);
      at = end;
    }
    onTag(name, attrs, inner);
    i = at;
  }
  return tags;
}

/**
 * An HTML body's facts as data flows and screens read them: { title,
 * metas: [{ name, content }], inputs: [{ name, value }] }, the title's text
 * with its whitespace collapsed, each <meta> with a name (or property, or
 * http-equiv) and content, and each hidden <input> with a name and a value.
 */
export function htmlFacts(text) {
  const facts = { title: null, metas: [], inputs: [] };
  if (typeof text !== 'string' || !text) return facts;
  scanTags(text, (name, attrs, inner) => {
    if (name === 'title' && facts.title === null && inner !== null) facts.title = decodeEntities(inner).replace(/\s+/g, ' ').trim();
    else if (name === 'meta') {
      const key = attrs.name ?? attrs.property ?? attrs['http-equiv'];
      if (key && attrs.content !== undefined) facts.metas.push({ name: key, content: attrs.content });
    } else if (name === 'input' && String(attrs.type ?? '').toLowerCase() === 'hidden' && attrs.name && attrs.value !== undefined) {
      facts.inputs.push({ name: attrs.name, value: attrs.value });
    }
  });
  return facts;
}
