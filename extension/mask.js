// Credential masking: the rules that keep the secrets a person types
// (passwords, one-time codes, card numbers and security codes, PINs, security
// answers, seed phrases) out of a capture, and the masker that applies them
// to network data before it is stored.
//
// The service worker imports it as a side-effect module (capture.js does),
// the page agent loads it as the first of its content scripts (see
// page/agent.js), to mask the URLs it sends, and the tests load it through
// node:vm. It is a classic script so that each loads this same file as it
// is, as the CLI can. It defines globalThis.netcaptureMask and nothing else,
// and uses no API beyond the language except atob and btoa, for Basic
// credentials.
//
// What it masks, and how, is docs/extension.md#credential-masking. In short:
//
//   - A value is masked by the name it is sent under (the key-name rule): a
//     JSON key, a form or query field, an XML element or attribute, a GraphQL
//     argument, a request header that is not a standard one. The name and the
//     name of its parent are split into words, which are looked up in the
//     vocabulary below.
//   - A value that is a card number is masked whatever its name (the card
//     rule): a brand's prefix and length, and the Luhn check.
//   - The password of Basic credentials and of a URL's userinfo.
//   - The values a person typed into a field whose value is a credential, as
//     the page agent reports them (the live-value rule): wherever a request
//     sends one, whatever its name. See liveValues().
//
// Masking splices: a tokenizer records where each value lies in the text,
// and only those spans are replaced. Everything else keeps its exact bytes,
// so large integers, number formatting and percent-encoding survive, and a
// body with nothing to mask comes out identical.
//
// Value links (links.js) read what a request sends with the same tokenizers,
// through leavesOf() and nestedLeaves().

(function (root) {
  'use strict';

  /** The version of these rules. Raised whenever what is masked changes. */
  const RULES = 1;
  /** An entry lists at most this many places that were masked. */
  const MAX_MASKED = 50;
  /** Text longer than this, in characters, is not parsed: the linear scans run instead. */
  const PARSE_LIMIT = 1_000_000;
  /** A text value up to this long is searched for card numbers written in groups. */
  const FREE_TEXT_LIMIT = 4096;

  const marker = (reason) => `[masked:${reason}]`;
  const MARKER = /^\[masked:[a-z-]+\]$/;

  // --- words ---------------------------------------------------------------

  const wordCache = new Map();

  /**
   * The words of a name, as the key-name rule compares them: split at every
   * character that is not a letter or a digit and at camelCase boundaries,
   * lower-cased, with trailing digits dropped. passwordConfirm is
   * ['password', 'confirm'], new_pin2 is ['new', 'pin'], X-2FA-Code is
   * ['x', '2fa', 'code'].
   */
  function words(name) {
    const key = String(name ?? '');
    let out = wordCache.get(key);
    if (out) return out;
    out = [];
    for (const part of key.split(/[^\p{L}\p{N}]+/u)) {
      if (!part) continue;
      const spaced = part
        .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
        .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
        .replace(/(\p{L}\p{N}+)(\p{Lu})/gu, '$1 $2');
      for (const piece of spaced.split(' ')) {
        const word = piece.toLowerCase().replace(/\p{N}+$/u, '');
        if (word) out.push(word);
      }
    }
    if (wordCache.size > 4000) wordCache.clear();
    wordCache.set(key, out);
    return out;
  }

  /**
   * The parts of a field name that name a value, split at '[', ']' and '.',
   * without array indices: user[password] is ['user', 'password'],
   * cards[0][number] is ['cards', 'number'].
   */
  function segments(name) {
    const key = String(name ?? '');
    if (!/[[\].]/.test(key)) return /^\d+$/.test(key) ? [] : [key];
    return key.split(/[[\].]+/).filter((s) => s && !/^\d+$/.test(s));
  }

  // --- the key-name rule ---------------------------------------------------

  /** Reasons and the words or phrases that give them, in the order they are tried. */
  const VOCABULARY = [
    ['card-security-code', ['cvv', 'cvv2', 'cvc', 'cvc2', 'csc', 'cvn', 'cav2', 'security code', 'card code', 'card verification']],
    ['card', ['card number', 'cardnumber', 'cc number', 'ccnum', 'credit card', 'debit card']],
    [
      'one-time-code',
      ['otp', 'totp', 'hotp', 'one time', 'verification code', 'verify code', 'mfa code', '2fa code', 'tfa code', 'sms code', 'backup code', 'recovery code', 'recovery key'],
    ],
    [
      'password',
      ['password', 'passwd', 'passwort', 'kennwort', 'pwd', 'pw', 'pword', 'pass', 'passphrase', 'passcode', 'senha', 'contrasena', 'contraseña', 'wachtwoord', 'salasana', 'losenord', 'mot de passe'],
    ],
    ['pin', ['pin', 'pin code']],
    ['credential', ['security answer', 'secret answer', 'memorable word', 'memorable information', 'seed phrase', 'mnemonic', 'private key']],
  ].map(([reason, phrases]) => [reason, phrases.map(words)]);

  function hasPhrase(list, phrase) {
    outer: for (let i = 0; i + phrase.length <= list.length; i++) {
      for (let j = 0; j < phrase.length; j++) if (list[i + j] !== phrase[j]) continue outer;
      return true;
    }
    return false;
  }

  /**
   * Why a value sent under `name`, inside `parent`, is masked, or null.
   * Phrases may run from the parent's words into the name's, so card[number]
   * reads as "card number". `value` matters only for `pan`, which is a card
   * number only when it is all digits.
   */
  function keyReason(name, parent = '', value = '') {
    const own = words(name);
    const up = parent ? words(parent) : [];
    const all = up.length ? up.concat(own) : own;
    if (!all.length) return null;
    for (const [reason, phrases] of VOCABULARY) for (const phrase of phrases) if (hasPhrase(all, phrase)) return reason;
    if (own.includes('pan') && /^\d+$/.test(String(value))) return 'card';
    if (own.includes('number') && up.includes('card')) return 'card';
    return null;
  }

  // --- the card rule -------------------------------------------------------

  /** Names under which a long number is an identifier, not a card: the card rule does not apply. */
  const NOT_CARDS = new Set(['id', 'ids', 'uuid', 'guid', 'ref', 'order', 'invoice', 'tracking', 'phone', 'tel', 'msisdn', 'imei', 'iccid', 'gtin', 'ean', 'upc', 'isbn', 'sku', 'ts', 'timestamp']);

  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  /** [prefix ranges as [low, high] of equal length, lengths]: the card brands' issuer numbers. */
  const BRANDS = [
    [[['4', '4']], [13, 16, 19]], // Visa
    [[['51', '55'], ['2221', '2720']], [16]], // Mastercard
    [[['34', '34'], ['37', '37']], [15]], // American Express
    [[['6011', '6011'], ['644', '649'], ['65', '65']], range(16, 19)], // Discover
    [[['3528', '3589']], range(16, 19)], // JCB
    [[['30', '30'], ['36', '36'], ['38', '39']], range(14, 19)], // Diners Club
    [[['62', '62']], range(16, 19)], // UnionPay
    [[['5018', '5018'], ['5020', '5020'], ['5038', '5038'], ['5893', '5893'], ['6304', '6304'], ['6759', '6759'], ['6761', '6763']], range(12, 19)], // Maestro
    [[['60', '60'], ['65', '65'], ['81', '82'], ['353', '353'], ['356', '356'], ['508', '508']], [16]], // RuPay
    [[['506099', '506198'], ['507865', '507964'], ['650002', '650027']], [16, 18, 19]], // Verve
    [[['9792', '9792']], [16]], // Troy
    [[['2200', '2204']], range(16, 19)], // Mir
    [[['1', '1']], [15]], // UATP
  ];

  function brandFits(digits) {
    for (const [prefixes, lengths] of BRANDS) {
      if (!lengths.includes(digits.length)) continue;
      for (const [low, high] of prefixes) {
        const head = digits.slice(0, low.length);
        if (head >= low && head <= high) return true;
      }
    }
    return false;
  }

  function luhn(digits) {
    let sum = 0;
    for (let i = digits.length - 1, double = false; i >= 0; i--, double = !double) {
      let d = digits.charCodeAt(i) - 48;
      if (double && (d *= 2) > 9) d -= 9;
      sum += d;
    }
    return sum % 10 === 0;
  }

  const CARD_SHAPE = /^\d[\d -]{10,22}\d$/;

  /** Whether `text`, whole, is a card number: 12 to 19 digits, spaces and dashes allowed, a brand's prefix and length, and the Luhn check. */
  function isCardNumber(text) {
    const s = String(text);
    if (s.length < 12 || s.length > 24 || !CARD_SHAPE.test(s)) return false;
    const digits = s.replace(/[ -]/g, '');
    return digits.length >= 12 && digits.length <= 19 && brandFits(digits) && luhn(digits);
  }

  /**
   * Whether `text`, whole, could be a card number still being typed: 12 to
   * 18 digits, spaces and dashes allowed between them, that begin with the
   * prefix of a brand whose numbers are longer. Its next digits would make
   * it one, and the last of them is the Luhn check digit, which the others
   * give away: such a value is no less a card number's.
   */
  function cardStart(text) {
    const s = String(text ?? '').trim();
    if (s.length < 12 || s.length > 24 || !/^\d[\d -]*$/.test(s)) return false;
    const digits = s.replace(/[ -]/g, '');
    if (digits.length < 12 || digits.length > 18) return false;
    for (const [prefixes, lengths] of BRANDS) {
      if (!lengths.some((n) => n > digits.length)) continue;
      for (const [low, high] of prefixes) {
        const head = digits.slice(0, low.length);
        if (head >= low && head <= high) return true;
      }
    }
    return false;
  }

  /** Whether the card rule applies to a value sent under `name` inside `parent`. */
  function cardsAllowed(name, parent) {
    for (const w of words(name)) if (NOT_CARDS.has(w)) return false;
    if (parent) for (const w of words(parent)) if (NOT_CARDS.has(w)) return false;
    return true;
  }

  /**
   * Card numbers written in groups (4-4-4-4, 4-4-4-4-3, 4-6-5) inside text,
   * as [start, end) pairs. The regular expression takes a fifth group of
   * three digits when there is one; when that 19-digit number is not a
   * card, the 16 digits before it are tried, since a card number followed
   * by its security code ("4242 4242 4242 4242 123") reads the same way.
   */
  const GROUPED = /(?<!\d)(?:\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{3})?|\d{4}([ -])\d{6}\2\d{5})(?!\d)/g;
  const FOUR_GROUPS = 19; // '4242 4242 4242 4242'.length
  function groupedCards(text) {
    const found = [];
    GROUPED.lastIndex = 0;
    for (let m; (m = GROUPED.exec(text)); ) {
      if (isCardNumber(m[0])) found.push([m.index, m.index + m[0].length]);
      else if (m[1] && m[0].length > FOUR_GROUPS && isCardNumber(m[0].slice(0, FOUR_GROUPS))) found.push([m.index, m.index + FOUR_GROUPS]);
      else GROUPED.lastIndex = m.index + 1;
    }
    return found;
  }

  /**
   * Whether text a person typed holds a card number: the whole of it, or,
   * in text of at most FREE_TEXT_LIMIT characters, one written in groups.
   * The page agent classifies a field by it (page/describe.js).
   */
  function cardIn(text) {
    const s = String(text ?? '').trim();
    if (isCardNumber(s)) return true;
    return s.length <= FREE_TEXT_LIMIT && groupedCards(s).length > 0;
  }

  // --- the live-value rule -------------------------------------------------
  //
  // The page agent reports the values of the fields a person types a
  // credential into (see page.js), and the service worker masks them wherever
  // a request sends them, whatever the name it sends them under: a leaf of
  // parsed text equal to one, in any of the forms it is encoded in, and in
  // text of no format, one of at least LIVE_TEXT_MIN characters wherever it
  // stands between characters that are neither letters nor digits. Values
  // shorter than LIVE_MIN characters are never used: they are too common.

  /** The shortest value the live-value rule uses. */
  const LIVE_MIN = 4;
  /** The shortest value it looks for inside text that reads as no format. */
  const LIVE_TEXT_MIN = 6;
  const REASON = /^[a-z][a-z-]{0,39}$/;
  const EMPTY_LIVE = Object.freeze({ exact: new Map(), text: Object.freeze([]), bytes: Object.freeze([]), size: 0 });

  /**
   * text as the bytes of its UTF-8 encoding, one character each, as atob()
   * gives a body's bytes. A lone surrogate is written as U+FFFD, as
   * TextEncoder writes it.
   */
  function utf8Bytes(text) {
    let out = '';
    for (const ch of text.toWellFormed()) {
      const c = ch.codePointAt(0);
      if (c < 0x80) out += ch;
      else if (c < 0x800) out += String.fromCharCode(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out += String.fromCharCode(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out += String.fromCharCode(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }

  /**
   * `value` as the bytes of each charset a binary body may hold it in, one
   * character each, as atob() gives a body's bytes: UTF-8, ISO-8859-1 and
   * windows-1252 when it has their characters, and UTF-16, little-endian
   * and big-endian, as it is and as sent (see sentForm()).
   */
  function byteForms(value) {
    const forms = [utf8Bytes(value)];
    if (/^[\x00-\xff]*$/.test(value)) forms.push(value);
    // windows-1252 writes 0x80 to 0x9F for the letters and signs of CP1252, and has no other character outside ISO-8859-1.
    const other = /[^\x00-\x7f\xa0-\xff]/g;
    if ((value.match(other) ?? []).every((c) => CP1252.includes(c))) forms.push(value.replace(other, (c) => String.fromCharCode(0x80 + CP1252.indexOf(c))));
    for (const text of new Set([value, sentForm(value)])) {
      let le = '';
      let be = '';
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        le += String.fromCharCode(c & 0xff, c >> 8);
        be += String.fromCharCode(c >> 8, c & 0xff);
      }
      forms.push(le, be);
    }
    return [...new Set(forms)];
  }

  /**
   * `value` as a browser sends it: with U+FFFD for each lone surrogate, as
   * a field cut inside an emoji holds, which a form, URLSearchParams, fetch,
   * XMLHttpRequest, TextEncoder and a URL all write in its place, %EF%BF%BD
   * percent-encoded. Any other value is sent as it is. A value is
   * URI-encoded in this form only: encodeURIComponent() throws on a lone
   * surrogate, and no URL or form holds one.
   */
  const sentForm = (value) => value.toWellFormed();

  /** A typed value as it is and as sent, each trimmed too. */
  const typedForms = (value) => {
    const sent = sentForm(value);
    return [value, value.trim(), sent, sent.trim()];
  };

  /**
   * The forms in which text of no format may hold `value`: as it is and as
   * sent (see sentForm()), and written as JSON, XML (in text, in either
   * quotes, and with every name XML has) and a URL (with %20 or + for its
   * spaces) escape it.
   */
  function textForms(value) {
    const forms = [];
    for (const text of new Set([value, sentForm(value)])) {
      const named = text.replace(/[&<>"']/g, (c) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' }[c]};`);
      forms.push(text, jsonEncode(text), escapeText(text), escapeQuoted('"')(text), escapeQuoted("'")(text), named);
    }
    const encoded = encodeURIComponent(sentForm(value));
    return [...new Set([...forms, encoded, encoded.replace(/%20/g, '+')])];
  }

  /**
   * The values the live-value rule masks, made ready to match, from
   * [{ value, reason }]: each value as it is and as sent (see sentForm()),
   * trimmed, URI-encoded, with + for its spaces, and JSON-escaped, so that
   * one sent in any of these forms inside another is found; those long
   * enough to look for inside text, in the forms text may hold them in (see
   * textForms()); and each as the bytes of the charsets a body may be in
   * (see byteForms()), to look for in a binary body. What is not a string
   * of at least LIVE_MIN characters with a reason is left out. The result
   * is what maskText(), maskUrl(), maskFrame() and maskEntry() take as
   * `live`.
   */
  function liveValues(list) {
    if (!Array.isArray(list) || !list.length) return EMPTY_LIVE;
    const reasons = new Map();
    for (const item of list) {
      const value = item?.value;
      const reason = item?.reason;
      if (typeof value !== 'string' || value.length < LIVE_MIN || typeof reason !== 'string' || !REASON.test(reason)) continue;
      if (MARKER.test(value) || reasons.has(value)) continue;
      reasons.set(value, reason);
    }
    if (!reasons.size) return EMPTY_LIVE;
    const exact = new Map();
    const text = [];
    const bytes = [];
    for (const [value, reason] of reasons) {
      const hit = Object.freeze({ value, reason });
      const sent = sentForm(value);
      const encoded = encodeURIComponent(sent);
      for (const form of [value, value.trim(), sent, sent.trim(), encoded, encoded.replace(/%20/g, '+'), jsonEncode(value), jsonEncode(sent)]) {
        if (form.length >= LIVE_MIN && !exact.has(form)) exact.set(form, hit);
      }
      if (value.length >= LIVE_TEXT_MIN) for (const form of textForms(value)) text.push({ form, hit });
      for (const form of byteForms(value)) bytes.push({ hit, bytes: form });
    }
    // The longest first, so that a value inside another is not replaced in it first.
    text.sort((a, b) => b.form.length - a.form.length);
    return Object.freeze({ exact, text: Object.freeze(text), bytes: Object.freeze(bytes), size: reasons.size });
  }

  /** `live` when it is what liveValues() makes, with something in it, else null. */
  const liveOf = (live) => (live && typeof live === 'object' && typeof live.exact?.get === 'function' && live.size > 0 ? live : null);

  /** The live value a leaf's value is, as it is or trimmed, or null. */
  const liveHit = (live, value) => {
    const text = String(value);
    return live.exact.get(text) ?? live.exact.get(text.trim()) ?? null;
  };

  /**
   * The live value an XML leaf could be whose references to names XML does
   * not define (leaf.wild, see xmlValue()) are each read as one character,
   * as nearly every name HTML defines stands for, and the rest of whose
   * value is as it is; or null. The rest must say enough of it: at least
   * LIVE_MIN characters, and at least half of the value's, so that a run
   * of &nbsp; is no PIN. Each value is walked once per part, from the
   * positions the parts before could have reached, so that none takes more
   * than linear time however many references there are.
   */
  function wildHit(live, leaf) {
    const parts = [];
    let at = 0;
    for (const [from, to] of leaf.wild) {
      parts.push(leaf.value.slice(at, from), null);
      at = to;
    }
    parts.push(leaf.value.slice(at));
    const literal = parts.reduce((n, part) => n + (part === null ? 0 : part.length), 0);
    if (literal < LIVE_MIN) return null;
    const wilds = leaf.wild.length;
    for (const [form, hit] of live.exact) {
      if (form.length < literal + wilds || form.length > literal + 2 * wilds || 2 * literal < form.length) continue;
      let positions = [0];
      for (const part of parts) {
        const next = new Set();
        for (const p of positions) {
          if (part === null) {
            if (p < form.length) next.add(p + (form.codePointAt(p) > 0xffff ? 2 : 1));
          } else if (form.startsWith(part, p)) next.add(p + part.length);
        }
        positions = [...next];
        if (!positions.length) break;
      }
      if (positions.includes(form.length)) return hit;
    }
    return null;
  }

  /**
   * The live value a leaf is (see liveHit()), read as it is or in one of
   * its other readings (leaf.readings(), as a form a page in a legacy
   * charset sends has them, and with `bytes`, for a leaf of a body read
   * byte by byte, byteReadings() of its value and of each of those), or,
   * for an XML leaf with references to names XML does not define, could be
   * (see wildHit()); or null.
   */
  function leafHit(live, leaf, bytes = false) {
    const hit = liveHit(live, leaf.value);
    if (hit) return hit;
    const readings = leaf.readings ? leaf.readings() : [];
    const others = bytes ? readings.concat(...[leaf.value, ...readings].map(byteReadings)) : readings;
    for (const other of others) {
      const found = liveHit(live, other);
      if (found) return found;
    }
    return leaf.wild ? wildHit(live, leaf) : null;
  }

  const ALNUM = /[\p{L}\p{N}]/u;

  /**
   * The live values of at least LIVE_TEXT_MIN characters inside text of no
   * format, in any of their forms there (see textForms()), where each
   * stands between characters that are neither letters nor digits, as
   * edits, those that would cut into an edit already made left out. Then
   * the same in the text read as XML's character data is (see
   * xmlTextView()), as an XML body too long to parse, or one that does not
   * parse, writes a value: through references (&#38;, &#x26;, &quot;) or
   * across CDATA sections; with `bytes`, also with the bytes 0x80 to 0x9F
   * read as windows-1252 has them (see byteReadings()).
   */
  function liveTextEdits(text, live, edits, bytes = false) {
    const made = edits.slice();
    const search = (s, at) => {
      for (const { form, hit } of live.text) {
        for (let i = s.indexOf(form); i !== -1; i = s.indexOf(form, i + 1)) {
          const end = i + form.length;
          if ((i > 0 && ALNUM.test(s[i - 1])) || (end < s.length && ALNUM.test(s[end]))) continue;
          const place = at(i, end, marker(hit.reason));
          if (made.some((e) => place.start < e.end && place.end > e.start)) continue;
          const edit = { ...place, path: '', reason: hit.reason, live: hit.value };
          made.push(edit);
          edits.push(edit);
        }
      }
    };
    search(text, (start, end, t) => ({ start, end, text: t }));
    const view = xmlTextView(text);
    if (!view) return;
    search(view.value, view.edit);
    if (bytes && /[\x80-\x9f]/.test(view.value)) search(cp1252(view.value), view.edit);
  }

  // --- views: a decoded value and where each of its characters came from ---
  //
  // A value is classified by what it decodes to, and replaced where its
  // characters lie in the text. view.at(k) is the position in the text of the
  // value's k-th character (at(value.length) is where the value ends), and
  // view.encode(s) writes s as the text writes values there. A view that
  // needs more to say where a replacement goes, as XML's does (see
  // xmlValue()), has edit(s, e, t) instead: viewEdit() asks either.

  const plainView = (text, start, end) => ({ value: text.slice(start, end), at: (k) => start + k, encode: (s) => s });

  /** How `view` has value[s, e) replaced with `t`: { start, end, text } in the text's own coordinates. */
  const viewEdit = (view, s, e, t) => (view.edit ? view.edit(s, e, t) : { start: view.at(s), end: view.at(e), text: view.encode(t) });

  const jsonEncode = (s) => JSON.stringify(s).slice(1, -1);
  const JSON_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

  /** The JSON string token at text[i], which is '"': { end, view }, or null when it is not a valid one before `limit`. */
  function jsonString(text, i, limit) {
    const start = i + 1;
    let j = start;
    for (; j < limit; j++) {
      const c = text.charCodeAt(j);
      if (c === 34) return { end: j + 1, view: { value: text.slice(start, j), at: (k) => start + k, encode: jsonEncode } };
      if (c === 92) break;
      if (c < 32) return null;
    }
    if (j >= limit) return null;
    let value = text.slice(start, j);
    const map = [];
    for (let k = start; k < j; k++) map.push(k);
    while (j < limit) {
      const c = text.charCodeAt(j);
      if (c === 34) {
        map.push(j);
        return { end: j + 1, view: { value, at: (k) => map[k], encode: jsonEncode } };
      }
      if (c < 32) return null;
      map.push(j);
      if (c !== 92) {
        value += text[j];
        j += 1;
        continue;
      }
      const e = text[j + 1];
      if (e === 'u') {
        const hex = text.slice(j + 2, j + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        value += String.fromCharCode(parseInt(hex, 16));
        j += 6;
      } else if (Object.prototype.hasOwnProperty.call(JSON_ESCAPES, e)) {
        value += JSON_ESCAPES[e];
        j += 2;
      } else {
        return null;
      }
    }
    return null;
  }

  const isHex = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
  const hexAt = (text, i, end) => i + 2 < end && text.charCodeAt(i) === 37 && isHex(text.charCodeAt(i + 1)) && isHex(text.charCodeAt(i + 2));

  /**
   * text[start, end) percent-decoded, '+' read as a space when `plus`, as a
   * view whose encode() percent-encodes. A sequence that is not UTF-8 decodes
   * to U+FFFD, as URLSearchParams has it.
   */
  function percentView(text, start, end, plus) {
    let simple = true;
    for (let i = start; i < end; i++) {
      const c = text.charCodeAt(i);
      if (c === 37 || (plus && c === 43)) {
        simple = false;
        break;
      }
    }
    if (simple) return { value: text.slice(start, end), at: (k) => start + k, encode: encodeURIComponent };
    let value = '';
    const map = [];
    for (let i = start; i < end; ) {
      if (hexAt(text, i, end)) {
        const lead = parseInt(text.substr(i + 1, 2), 16);
        const length = lead < 0x80 ? 1 : lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
        let ok = length > 0 && i + 3 * length <= end;
        for (let k = 1; ok && k < length; k++) ok = hexAt(text, i + 3 * k, end) && (parseInt(text.substr(i + 3 * k + 1, 2), 16) & 0xc0) === 0x80;
        let decoded = '\uFFFD';
        let used = 3;
        if (ok) {
          try {
            decoded = decodeURIComponent(text.slice(i, i + 3 * length));
            used = 3 * length;
          } catch {
            /* an overlong or surrogate sequence: one U+FFFD for its first byte */
          }
        }
        for (let k = 0; k < decoded.length; k++) map.push(i);
        value += decoded;
        i += used;
      } else {
        value += plus && text.charCodeAt(i) === 43 ? ' ' : text[i];
        map.push(i);
        i += 1;
      }
    }
    map.push(end);
    return { value, at: (k) => map[k], encode: encodeURIComponent };
  }

  // --- other readings of what a form sends ----------------------------------
  //
  // A page in a legacy charset sends its forms in that charset, ISO-8859-1
  // or windows-1252 for most: their bytes, percent-encoded, are not UTF-8,
  // and a character the charset has not is written as a numeric character
  // reference (&#1087;), in urlencoded, multipart and text/plain forms
  // alike. JavaScript's escape() writes ISO-8859-1 bytes too, and %uXXXX
  // beyond them. The live-value rule reads a form's values these ways as
  // well as the way they are read for the other rules (leaf.readings()).

  const CP1252 =
    '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f' +
    '\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';
  /** Text whose characters are ISO-8859-1 bytes, read as windows-1252, which browsers send for ISO-8859-1 too: 0x80 to 0x9F are its letters and signs. */
  const cp1252 = (s) => s.replace(/[\x80-\x9f]/g, (c) => CP1252[c.charCodeAt(0) - 0x80]);
  const NUMERIC_REFERENCE = /&#(?:0*(\d{1,7})|[xX]0*([0-9a-fA-F]{1,6}));/g;
  /** Text with its numeric character references decoded, as a form's charset fallback writes them. */
  const numericReferences = (s) => s.replace(NUMERIC_REFERENCE, (m, d, x) => codePoint(d !== undefined ? parseInt(d, 10) : parseInt(x, 16)) ?? m);

  /** Readings of `values` with their numeric character references decoded, for those that hold one. */
  const withReferences = (values) => values.filter((v) => v.includes('&#')).map(numericReferences);

  /**
   * The other readings of percent-encoded text[start, end), whose UTF-8
   * reading is `value`: when it holds a byte above 0x7F or %uXXXX, each %XX
   * as a character of ISO-8859-1 and of windows-1252 and each %uXXXX as a
   * UTF-16 unit, as escape() writes them; and each reading with its
   * numeric character references decoded. Bytes a legacy charset writes
   * can be UTF-8 too: Ö² is %D6%B2 in windows-1252, which is U+05B2 in
   * UTF-8.
   */
  function percentReadings(text, start, end, plus, value) {
    const out = [];
    const raw = text.slice(start, end);
    if (/%(?:[89a-fA-F][0-9a-fA-F]|u[0-9a-fA-F]{4})/.test(raw)) {
      let latin = '';
      for (let i = 0; i < raw.length; ) {
        if (/^%u[0-9a-fA-F]{4}/.test(raw.slice(i, i + 6))) {
          latin += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
          i += 6;
        } else if (hexAt(raw, i, raw.length)) {
          latin += String.fromCharCode(parseInt(raw.slice(i + 1, i + 3), 16));
          i += 3;
        } else {
          latin += plus && raw[i] === '+' ? ' ' : raw[i];
          i += 1;
        }
      }
      out.push(latin);
      if (/[\x80-\x9f]/.test(latin)) out.push(cp1252(latin));
    }
    return out.concat(withReferences([value, ...out]));
  }

  /** Text whose characters are bytes, read as UTF-8, or null when they are not UTF-8. */
  function utf8Decode(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; ) {
      const lead = bytes.charCodeAt(i);
      if (lead < 0x80) {
        out += bytes[i];
        i += 1;
        continue;
      }
      const more = lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : 0;
      if (!more || i + more >= bytes.length) return null;
      let cp = lead & (0x3f >> more);
      for (let k = 1; k <= more; k++) {
        const next = bytes.charCodeAt(i + k);
        if ((next & 0xc0) !== 0x80) return null;
        cp = (cp << 6) | (next & 0x3f);
      }
      if ((more === 2 && cp < 0x800) || (more === 3 && cp < 0x10000) || codePoint(cp) === null) return null;
      out += String.fromCodePoint(cp);
      i += more + 1;
    }
    return out;
  }

  /**
   * The other readings of a value read from a body's bytes, one character
   * each, which is its ISO-8859-1 reading: UTF-8, when its bytes are UTF-8,
   * and windows-1252; each with its numeric character references decoded.
   * A character above 0xFF is no byte but what a reference or an escape
   * the tokenizer decoded stands for, as a page in a legacy charset writes
   * the letters it has not (&#1087;, \u043f): it stays as it is, and the
   * runs of bytes between such characters are read as UTF-8 each.
   */
  function byteReadings(value) {
    if (!/[\x80-\xff]/.test(value)) return [];
    const out = [];
    let utf8 = true;
    const decoded = value.replace(/[\x00-\xff]+/g, (run) => {
      const text = utf8Decode(run);
      if (text === null) utf8 = false;
      return text ?? run;
    });
    if (utf8) out.push(decoded);
    if (/[\x80-\x9f]/.test(value)) out.push(cp1252(value));
    return out.concat(withReferences(out));
  }

  // --- tokenizers ----------------------------------------------------------
  //
  // Each turns a text into leaves: { kind, name, parent, path, start, end,
  // value, view, form }. `name` and `parent` are what the key-name rule reads;
  // [start, end) is the span the whole value takes in the text; `form` says
  // how a whole replacement is written there ('json', 'url', 'raw'); `view`,
  // when there is one, lets a part of a string value be replaced.

  function skipWs(text, i, end) {
    while (i < end) {
      const c = text.charCodeAt(i);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      i += 1;
    }
    return i;
  }

  const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const pathPart = (key) => (/^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`);

  /**
   * The string and number leaves of JSON text, or null when the text is not
   * one JSON value. With `booleans`, true and false too, as leaves of kind
   * 'boolean', which no rule masks: value links (links.js) read them.
   */
  function jsonLeaves(text, booleans = false) {
    const end = text.length;
    const leaves = [];
    const stack = [];
    let i = skipWs(text, 0, end);
    // Where the next value goes: its name and its parent's, and its path.
    let name = '';
    let parent = '';
    let path = '$';

    /** Position at the next member of `frame`: its key and ':' for an object. */
    const enter = (frame) => {
      if (frame.array) {
        name = frame.name;
        parent = frame.parent;
        path = `${frame.path}[${frame.count++}]`;
        return true;
      }
      if (text.charCodeAt(i) !== 34) return false;
      const key = jsonString(text, i, end);
      if (!key) return false;
      i = skipWs(text, key.end, end);
      if (text.charCodeAt(i) !== 58) return false;
      i = skipWs(text, i + 1, end);
      const parts = segments(key.view.value);
      name = parts.length ? parts[parts.length - 1] : frame.name;
      parent = parts.length > 1 ? parts[parts.length - 2] : parts.length ? frame.name : frame.parent;
      path = frame.path + pathPart(key.view.value);
      return true;
    };

    let expectValue = true;
    for (;;) {
      if (expectValue) {
        if (i >= end) return null;
        const c = text.charCodeAt(i);
        if (c === 123 || c === 91) {
          const frame = { array: c === 91, count: 0, name, parent, path };
          stack.push(frame);
          i = skipWs(text, i + 1, end);
          if (text.charCodeAt(i) === (frame.array ? 93 : 125)) {
            stack.pop();
            i += 1;
            expectValue = false;
          } else if (!enter(frame)) {
            return null;
          }
          continue;
        }
        if (c === 34) {
          const s = jsonString(text, i, end);
          if (!s) return null;
          leaves.push({ kind: 'string', name, parent, path, start: i, end: s.end, value: s.view.value, view: s.view, form: 'json' });
          i = s.end;
        } else if (c === 45 || (c >= 48 && c <= 57)) {
          NUMBER.lastIndex = i;
          const m = NUMBER.exec(text);
          if (!m) return null;
          leaves.push({ kind: 'number', name, parent, path, start: i, end: i + m[0].length, value: m[0], view: null, form: 'json' });
          i += m[0].length;
        } else if (text.startsWith('true', i) || text.startsWith('false', i)) {
          const value = text.startsWith('true', i) ? 'true' : 'false';
          if (booleans) leaves.push({ kind: 'boolean', name, parent, path, start: i, end: i + value.length, value, view: null, form: 'json' });
          i += value.length;
        } else if (text.startsWith('null', i)) i += 4;
        else return null;
        expectValue = false;
        continue;
      }
      i = skipWs(text, i, end);
      const frame = stack[stack.length - 1];
      if (!frame) return i === end ? leaves : null;
      const c = text.charCodeAt(i);
      if (c === 44) {
        i = skipWs(text, i + 1, end);
        if (!enter(frame)) return null;
        expectValue = true;
      } else if (c === (frame.array ? 93 : 125)) {
        stack.pop();
        i += 1;
      } else {
        return null;
      }
    }
  }

  /**
   * The fields of urlencoded text between `start` and `end`, as a query
   * string or a form body has them. `index` counts the non-empty fields, as
   * a list of parameters does.
   */
  function formLeaves(text, start = 0, end = text.length) {
    const leaves = [];
    let index = 0;
    for (let i = start; i <= end; ) {
      let amp = text.indexOf('&', i);
      if (amp === -1 || amp > end) amp = end;
      if (amp > i) {
        let eq = text.indexOf('=', i);
        if (eq >= amp) eq = -1;
        if (eq !== -1) {
          const field = percentView(text, i, eq, true).value;
          const parts = segments(field);
          const view = percentView(text, eq + 1, amp, true);
          leaves.push({
            kind: 'string',
            name: parts.length ? parts[parts.length - 1] : field,
            parent: parts.length > 1 ? parts[parts.length - 2] : '',
            path: field,
            start: eq + 1,
            end: amp,
            value: view.value,
            view,
            form: 'url',
            index,
            readings: () => percentReadings(text, eq + 1, amp, true, view.value),
          });
        }
        index += 1;
      }
      i = amp + 1;
    }
    return leaves;
  }

  /** Whether text reads as urlencoded fields: name=value pairs joined by '&', nothing else. */
  const FORM_SHAPE = /^[^=&\s]+=[^&\s]*(?:&[^=&\s]+=[^&\s]*)*$/;

  function boundaryOf(mimeType) {
    const m = /^\s*multipart\/form-data\s*;.*?\bboundary=(?:"([^"]+)"|([^\s;]+))/i.exec(mimeType || '');
    return m ? (m[1] ?? m[2]) : null;
  }

  /**
   * The text fields of a multipart/form-data body. File parts are not read;
   * with `files`, each gives its file name, as a leaf of kind 'file' that no
   * rule masks, which value links (links.js) read. With `parts`, an array,
   * each file part is pushed to it as { start, end, path, type, text }: its
   * content's span, its field's name, its Content-Type, and whether that is
   * a type of text, as the part a page appends as a Blob of JSON is (see
   * maskText()).
   */
  function multipartLeaves(text, boundary, files = false, parts = null) {
    const delimiter = `--${boundary}`;
    const leaves = [];
    let at = text.indexOf(delimiter);
    if (at === -1) return null;
    for (;;) {
      at += delimiter.length;
      if (text.startsWith('--', at)) break;
      const lineEnd = text.indexOf('\r\n', at);
      if (lineEnd === -1) break;
      const next = text.indexOf(`\r\n${delimiter}`, lineEnd);
      if (next === -1) break;
      const headEnd = text.indexOf('\r\n\r\n', lineEnd);
      if (headEnd !== -1 && headEnd < next) {
        const disposition = /^content-disposition:\s*form-data\s*;(.*)$/im.exec(text.slice(lineEnd, headEnd))?.[1];
        const file = disposition && /\bfilename\*?=/i.test(disposition);
        const field = disposition ? /\bname="([^"]*)"/i.exec(disposition)?.[1] : undefined;
        if (file && parts && field != null) {
          const type = /^content-type:[ \t]*([^\r\n]*)$/im.exec(text.slice(lineEnd, headEnd))?.[1] ?? '';
          parts.push({ start: headEnd + 4, end: next, path: field, type, text: TEXT_TYPE.test(type) });
        }
        if (file && files && field != null) {
          // Chrome writes a quote, a carriage return and a line feed in a file name as %22, %0D and %0A.
          const name = /\bfilename="([^"]*)"/i.exec(disposition)?.[1]?.replace(/%22|%0D|%0A/gi, (m) => ({ '%22': '"', '%0D': '\r', '%0A': '\n' })[m.toUpperCase()]);
          const parts = segments(field);
          if (name) leaves.push({ kind: 'file', name: parts.length ? parts[parts.length - 1] : field, parent: parts.length > 1 ? parts[parts.length - 2] : '', path: field, start: headEnd + 4, end: next, value: name, view: null, form: 'raw' });
        } else if (!file && field != null) {
          const parts = segments(field);
          const start = headEnd + 4;
          const value = text.slice(start, next);
          leaves.push({
            kind: 'string',
            name: parts.length ? parts[parts.length - 1] : field,
            parent: parts.length > 1 ? parts[parts.length - 2] : '',
            path: field,
            start,
            end: next,
            value,
            view: plainView(text, start, next),
            form: 'raw',
            readings: () => withReferences([value]),
          });
        }
      }
      at = next + 2;
    }
    return leaves;
  }

  const XML_NAME = /[A-Za-z_:][\w.:-]*/y;
  const localName = (name) => name.slice(name.lastIndexOf(':') + 1);

  // An XML value is read as a parser gives it to the server: its references
  // decoded (the five names XML defines, and characters by decimal or hex
  // number), an element's CDATA sections joined with the text around them,
  // a line end read as a line feed, and in an attribute, a tab or a line
  // break as a space. A reference to a name XML does not define, as HTML
  // has (&eacute;), is kept as it is written, and is noted in the leaf's
  // `wild`, for the live-value rule to read it as any character (see
  // wildHit()). The live-value rule reads a value as it is written too
  // (leaf.readings()), as a page that writes XML without escaping what was
  // typed sends it: a tab in an attribute, or &lt; typed as it is. The view
  // replaces part of a value where its characters lie, written as text is
  // written there (see xmlValue()).

  /** A leaf's readings() when what is written, text[start, end), is not its value: that text. */
  const asWritten = (text, start, end, value) => {
    const raw = text.slice(start, end);
    return raw === value ? {} : { readings: () => [raw] };
  };

  const XML_NAMED = new Map([
    ['amp', '&'],
    ['lt', '<'],
    ['gt', '>'],
    ['quot', '"'],
    ['apos', "'"],
  ]);
  // A number may have any number of leading zeros, as XML allows: &#00038; is &.
  const REFERENCE = /&(?:#0*(\d{1,7})|#[xX]0*([0-9a-fA-F]{1,6})|([A-Za-z_:][\w.:-]{0,63}));/y;
  /** The character a numeric reference's code point is, or null for one no character has. */
  const codePoint = (n) => (n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : null);

  const escapeText = (s) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
  const escapeQuoted = (quote) => (s) => s.replace(quote === '"' ? /[&<"]/g : /[&<']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '"' ? '&quot;' : '&apos;'));
  const escapeCdata = (s) => s.replaceAll(']]>', ']]]]><![CDATA[>');

  /**
   * The value of XML character data, from its `segments`: [{ start, end,
   * cdata, open, close }], one attribute value (`quote` its quote), or the
   * text and CDATA sections between two tags, `start` and `end` bounding
   * each one's content, `open` and `close` a CDATA section's markup.
   * Returns { value, view, wild }: `wild` the [from, to) spans of `value`
   * that are references to names XML does not define. view.edit(s, e, t)
   * says how value[s, e) is replaced with `t` in the text: escaped as its
   * place has text written, and where it runs from one segment into
   * another, with the CDATA sections it cuts closed before it and opened
   * again after it. A CDATA section it begins or ends goes with it, markup
   * and all, unless white space was trimmed from inside it (see
   * trimRun()), which is not part of the value and stays.
   */
  function xmlValue(text, segments, quote = null) {
    const encodeIn = (segment) => (segment.cdata ? escapeCdata : quote ? escapeQuoted(quote) : escapeText);
    if (segments.length === 1) {
      const [only] = segments;
      const raw = text.slice(only.start, only.end);
      if (!(only.cdata ? /\r/ : quote ? /[&\r\t\n]/ : /[&\r]/).test(raw)) {
        const encode = encodeIn(only);
        return { value: raw, wild: [], view: { value: raw, edit: (s, e, t) => ({ start: only.start + s, end: only.start + e, text: encode(t) }) } };
      }
    }
    let value = '';
    const starts = [];
    const ends = [];
    const owner = [];
    const wild = [];
    const first = [];
    const last = [];
    const put = (ch, from, to, k) => {
      value += ch;
      for (let u = 0; u < ch.length; u++) {
        starts.push(from);
        ends.push(to);
        owner.push(k);
      }
    };
    segments.forEach((segment, k) => {
      first[k] = value.length;
      for (let i = segment.start; i < segment.end; ) {
        const c = text.charCodeAt(i);
        if (c === 13) {
          const to = i + 1 < segment.end && text.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
          put(quote ? ' ' : '\n', i, to, k);
          i = to;
          continue;
        }
        if (quote && (c === 9 || c === 10)) {
          put(' ', i, i + 1, k);
          i += 1;
          continue;
        }
        if (c === 38 && !segment.cdata) {
          REFERENCE.lastIndex = i;
          const m = REFERENCE.exec(text);
          const to = m ? i + m[0].length : 0;
          if (m && to <= segment.end) {
            const ch = m[3] === undefined ? codePoint(m[1] !== undefined ? parseInt(m[1], 10) : parseInt(m[2], 16)) : (XML_NAMED.get(m[3]) ?? null);
            if (ch !== null) {
              put(ch, i, to, k);
              i = to;
              continue;
            }
            if (m[3] !== undefined) {
              const from = value.length;
              for (let j = i; j < to; j++) put(text[j], j, j + 1, k);
              wild.push([from, value.length]);
              i = to;
              continue;
            }
          }
        }
        put(text[i], i, i + 1, k);
        i += 1;
      }
      last[k] = value.length - 1;
    });
    const edit = (s, e, t) => {
      const a = owner[s];
      const b = owner[e - 1];
      if (a === b) return { start: starts[s], end: ends[e - 1], text: encodeIn(segments[a])(t) };
      // From one segment into another: text, between the CDATA sections it cuts.
      let start = starts[s];
      let end = ends[e - 1];
      let out = escapeText(t);
      if (segments[a].cdata) {
        if (s === first[a] && segments[a].start === segments[a].open + 9) start = segments[a].open;
        else out = `]]>${out}`;
      }
      if (segments[b].cdata) {
        if (e - 1 === last[b] && segments[b].end === segments[b].close - 3) end = segments[b].close;
        else out += '<![CDATA[';
      }
      return { start, end, text: out };
    };
    return { value, wild, view: { value, edit } };
  }

  /** `run`, the character data between two tags, without the white space it begins and ends with: the segments left. */
  function trimRun(text, run) {
    const segments = run.filter((s) => s.end > s.start);
    while (segments.length) {
      const s = segments[0];
      while (s.start < s.end && /\s/.test(text[s.start])) s.start += 1;
      if (s.start < s.end) break;
      segments.shift();
    }
    while (segments.length) {
      const s = segments[segments.length - 1];
      while (s.end > s.start && /\s/.test(text[s.end - 1])) s.end -= 1;
      if (s.end > s.start) break;
      segments.pop();
    }
    return segments;
  }

  /**
   * The element text and attribute values of an XML document, or null when
   * it does not read as one. An element's text is its character data
   * between two tags: text, references and CDATA sections, which comments
   * and processing instructions do not interrupt. A value of more than one
   * segment spans them whole, the markup of a CDATA section it begins or
   * ends with included, so that a marker replaces it whole; a CDATA section
   * alone keeps its markup. Where it lies, and how a marker replaces it
   * whole, is its view's edit of all of it (see wholeEdit()).
   */
  function xmlLeaves(text) {
    const leaves = [];
    const stack = [];
    const end = text.length;
    let run = [];
    const flush = () => {
      const segments = trimRun(text, run);
      run = [];
      if (!segments.length || !stack.length) return;
      const { value, view, wild } = xmlValue(text, segments);
      const span = view.edit(0, value.length, '');
      leaves.push({
        kind: 'string',
        name: stack[stack.length - 1],
        parent: stack[stack.length - 2] ?? '',
        path: `/${stack.join('/')}`,
        start: span.start,
        end: span.end,
        value,
        view,
        form: 'raw',
        ...asWritten(text, segments[0].start, segments[segments.length - 1].end, value),
        ...(wild.length ? { wild } : {}),
      });
    };
    let i = 0;
    while (i < end) {
      const lt = text.indexOf('<', i);
      if (lt === -1) {
        run.push({ start: i, end, cdata: false });
        break;
      }
      if (lt > i) run.push({ start: i, end: lt, cdata: false });
      if (text.startsWith('<!--', lt)) {
        const close = text.indexOf('-->', lt + 4);
        i = close === -1 ? end : close + 3;
        continue;
      }
      if (text.startsWith('<![CDATA[', lt)) {
        const close = text.indexOf(']]>', lt + 9);
        if (close === -1) return null;
        run.push({ start: lt + 9, end: close, cdata: true, open: lt, close: close + 3 });
        i = close + 3;
        continue;
      }
      if (text.startsWith('<?', lt)) {
        const close = text.indexOf('?>', lt + 2);
        i = close === -1 ? end : close + 2;
        continue;
      }
      flush();
      if (text.startsWith('<!', lt)) {
        const close = text.indexOf('>', lt);
        i = close === -1 ? end : close + 1;
      } else if (text[lt + 1] === '/') {
        const close = text.indexOf('>', lt);
        if (close === -1) return null;
        stack.pop();
        i = close + 1;
      } else {
        XML_NAME.lastIndex = lt + 1;
        const tag = XML_NAME.exec(text)?.[0];
        if (!tag) return null;
        const element = localName(tag);
        let j = lt + 1 + tag.length;
        for (;;) {
          while (j < end && /\s/.test(text[j])) j += 1;
          if (text[j] === '>') {
            stack.push(element);
            j += 1;
            break;
          }
          if (text.startsWith('/>', j)) {
            j += 2;
            break;
          }
          XML_NAME.lastIndex = j;
          const attribute = XML_NAME.exec(text)?.[0];
          if (!attribute) return null;
          j += attribute.length;
          while (j < end && /\s/.test(text[j])) j += 1;
          if (text[j] !== '=') return null;
          j += 1;
          while (j < end && /\s/.test(text[j])) j += 1;
          const quote = text[j];
          if (quote !== '"' && quote !== "'") return null;
          const close = text.indexOf(quote, j + 1);
          if (close === -1) return null;
          const { value, view, wild } = xmlValue(text, [{ start: j + 1, end: close, cdata: false }], quote);
          leaves.push({
            kind: 'string',
            name: localName(attribute),
            parent: element,
            path: `/${stack.concat(element).join('/')}/@${localName(attribute)}`,
            start: j + 1,
            end: close,
            value,
            view,
            form: 'raw',
            ...asWritten(text, j + 1, close, value),
            ...(wild.length ? { wild } : {}),
          });
          j = close + 1;
        }
        i = j;
      }
    }
    flush();
    return leaves;
  }

  /**
   * Text that is not parsed, read as an XML parser reads character data, to
   * look for typed values in (see liveTextEdits()): over the whole text,
   * tags and all, the references XML defines decoded and the markup of
   * CDATA sections taken out; or null when it has neither. Returns { value,
   * edit }, edit(s, e, t) saying how value[s, e) is replaced with `t`, a
   * marker, in the text, as xmlValue()'s view does: a reference it touches
   * replaced whole, and a CDATA section it runs into or out of closed
   * before it or opened again after it, or replaced markup and all when it
   * takes the section's first or last character. Each piece of `value` is
   * noted by where it begins (at) and where it comes from (from, to), so
   * that the cost is linear in the text and in its references.
   */
  function xmlTextView(text) {
    if (!text.includes('&') && !text.includes('<![CDATA[')) return null;
    const at = [];
    const from = [];
    const to = [];
    const ref = [];
    const section = [];
    const sections = [];
    const parts = [];
    let length = 0;
    let decoded = false;
    const piece = (a, b, value, isRef, k) => {
      at.push(length);
      from.push(a);
      to.push(b);
      ref.push(isRef);
      section.push(k);
      parts.push(value);
      length += value.length;
    };
    let run = 0;
    const SPECIAL = /&|<!\[CDATA\[/g;
    for (let m; (m = SPECIAL.exec(text)); ) {
      const i = m.index;
      if (m[0] === '&') {
        REFERENCE.lastIndex = i;
        const r = REFERENCE.exec(text);
        const ch = !r ? null : r[3] === undefined ? codePoint(r[1] !== undefined ? parseInt(r[1], 10) : parseInt(r[2], 16)) : (XML_NAMED.get(r[3]) ?? null);
        if (ch === null) continue;
        if (i > run) piece(run, i, text.slice(run, i), false, -1);
        piece(i, i + r[0].length, ch, true, -1);
        run = SPECIAL.lastIndex = i + r[0].length;
        decoded = true;
        continue;
      }
      const close = text.indexOf(']]>', i + 9);
      if (close === -1) break;
      if (i > run) piece(run, i, text.slice(run, i), false, -1);
      sections.push({ open: i, close: close + 3 });
      if (close > i + 9) piece(i + 9, close, text.slice(i + 9, close), false, sections.length - 1);
      run = SPECIAL.lastIndex = close + 3;
      decoded = true;
    }
    if (!decoded) return null;
    if (text.length > run) piece(run, text.length, text.slice(run), false, -1);
    /** The piece value[k] lies in. */
    const locate = (k) => {
      let low = 0;
      let high = at.length - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (at[mid] <= k) low = mid;
        else high = mid - 1;
      }
      return low;
    };
    const edit = (s, e, t) => {
      const a = locate(s);
      const b = locate(e - 1);
      let start = ref[a] ? from[a] : from[a] + (s - at[a]);
      let end = ref[b] ? to[b] : from[b] + (e - at[b]);
      let out = t;
      if (section[a] !== section[b]) {
        const head = sections[section[a]];
        const tail = sections[section[b]];
        if (head) {
          if (start === head.open + 9) start = head.open;
          else out = `]]>${out}`;
        }
        if (tail) {
          if (end === tail.close - 3) end = tail.close;
          else out += '<![CDATA[';
        }
      }
      return { start, end, text: out };
    };
    return { value: parts.join(''), edit };
  }

  /** Whether text reads as a GraphQL document (the test capture.js uses for _operation). */
  const GRAPHQL_DOCUMENT = /^[\s,]*(?:#[^\n]*\n[\s,]*)*(?:(?:query|mutation|subscription|fragment)\b[^{]*)?\{(?![\s,]*["}])/;
  const GRAPHQL_NAME = /[_A-Za-z][_0-9A-Za-z]*/y;

  /** A GraphQL string value's text, for the rules to read. */
  function graphqlStringValue(token) {
    if (token.startsWith('"""')) return token.slice(3, -3);
    try {
      return JSON.parse(token);
    } catch {
      return token.slice(1, -1);
    }
  }

  /**
   * The string arguments written into a GraphQL document, such as
   * login(password: "…") or input: {pin: "…"}: each named by its argument or
   * field, inside the field or argument whose parentheses or braces hold it.
   * Variables are not here: they are sent apart, as JSON.
   */
  function graphqlLeaves(doc) {
    const leaves = [];
    const stack = [];
    const end = doc.length;
    let lastName = null;
    let argument = null; // a name just followed by ':'
    let afterName = false;
    for (let i = 0; i < end; ) {
      const c = doc[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ',' || c === '\uFEFF') {
        i += 1;
        continue;
      }
      if (c === '#') {
        const eol = doc.indexOf('\n', i);
        i = eol === -1 ? end : eol + 1;
        continue;
      }
      if (c === '"') {
        // The view lets a card number written in groups inside the string be
        // replaced on its own: a block string's text is read as it is, a
        // quoted string's through its escapes, which are JSON's.
        let close;
        let view = null;
        if (doc.startsWith('"""', i)) {
          close = doc.indexOf('"""', i + 3);
          while (close !== -1 && doc[close - 1] === '\\') close = doc.indexOf('"""', close + 3);
          if (close !== -1) view = plainView(doc, i + 3, close);
          close = close === -1 ? end : close + 3;
        } else {
          let j = i + 1;
          while (j < end && doc[j] !== '"' && doc[j] !== '\n') j += doc[j] === '\\' ? 2 : 1;
          close = Math.min(end, j + 1);
          const s = argument !== null ? jsonString(doc, i, close) : null;
          if (s && s.end === close) view = s.view;
        }
        if (argument !== null) {
          leaves.push({
            kind: 'string',
            name: argument,
            parent: stack[stack.length - 1] ?? '',
            path: argument,
            start: i,
            end: close,
            value: view ? view.value : graphqlStringValue(doc.slice(i, close)),
            view,
            form: 'json',
          });
        }
        argument = null;
        afterName = false;
        i = close;
        continue;
      }
      if (c === '(' || c === '{' || c === '[') {
        stack.push(argument ?? lastName ?? '');
        argument = null;
        afterName = false;
        i += 1;
        continue;
      }
      if (c === ')' || c === '}' || c === ']') {
        stack.pop();
        argument = null;
        afterName = false;
        i += 1;
        continue;
      }
      if (c === ':') {
        argument = afterName ? lastName : null;
        afterName = false;
        i += 1;
        continue;
      }
      GRAPHQL_NAME.lastIndex = i;
      const name = GRAPHQL_NAME.exec(doc)?.[0];
      if (name) {
        // A name after `argument:` is a value (an enum, a type): it ends the argument.
        lastName = name;
        afterName = true;
        argument = null;
        i += name.length;
        continue;
      }
      argument = null;
      afterName = false;
      i += 1;
    }
    return leaves;
  }

  // Text that is not parsed, because it is too long or reads as no format:
  // "key": "value" and key=value pairs found by a linear scan. A key is read
  // only without escapes, so that every quote costs at most one short look
  // ahead: with escapes allowed, text made of \" pairs took a second a
  // megabyte.
  //
  // Within a line, as in a query string, a value ends at a space, a quote,
  // ';', '<', '>' or '&', which a URL would have percent-encoded. A pair that
  // begins a line is read to the end of the line instead, as a text/plain
  // form writes each field (name=value\r\n, nothing encoded), so that a
  // password with spaces or such characters is masked whole; only '&' and
  // another name= end it there, as in urlencoded text.
  const LINEAR_JSON = /"([^"\\\r\n]{1,256})"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  const LINEAR_FORM = /(^|[?&;\s])([^=&?;\s"'<>]{1,256})=([^&;\s"'<>]+)/g;
  const LINEAR_LINE = /^([ \t]*)([^=&?;\s"'<>]{1,256})=((?:[^&\r\n]|&(?![^=&?;\s"'<>]{1,256}=))+)/gm;

  /** A key=value leaf of the linear scan, from the pair's name and value as written and where the value starts. */
  function linearFormLeaf(name, raw, start) {
    const field = percentView(name, 0, name.length, true).value;
    const parts = segments(field);
    const value = percentView(raw, 0, raw.length, true).value;
    return {
      kind: 'string',
      name: parts[parts.length - 1] ?? '',
      parent: parts[parts.length - 2] ?? '',
      path: field,
      start,
      end: start + raw.length,
      value,
      view: null,
      form: 'url',
      readings: () => percentReadings(raw, 0, raw.length, true, value),
    };
  }

  function linearLeaves(text) {
    const leaves = [];
    LINEAR_JSON.lastIndex = 0;
    for (let m; (m = LINEAR_JSON.exec(text)); ) {
      let key = m[1];
      try {
        key = JSON.parse(`"${m[1]}"`);
      } catch {
        /* kept as written */
      }
      const start = m.index + m[0].length - m[2].length;
      let value = m[2];
      if (value.startsWith('"')) {
        try {
          value = JSON.parse(value);
        } catch {
          value = value.slice(1, -1);
        }
      }
      const parts = segments(key);
      leaves.push({ kind: m[2].startsWith('"') ? 'string' : 'number', name: parts[parts.length - 1] ?? '', parent: parts[parts.length - 2] ?? '', path: key, start, end: start + m[2].length, value, view: null, form: 'json' });
    }
    // A pair that begins a line is found by both scans, and kept as the line scan reads it.
    const lineStarts = new Set();
    LINEAR_LINE.lastIndex = 0;
    for (let m; (m = LINEAR_LINE.exec(text)); ) {
      const start = m.index + m[1].length + m[2].length + 1;
      lineStarts.add(start);
      leaves.push(linearFormLeaf(m[2], m[3], start));
    }
    LINEAR_FORM.lastIndex = 0;
    for (let m; (m = LINEAR_FORM.exec(text)); ) {
      const start = m.index + m[1].length + m[2].length + 1;
      if (!lineStarts.has(start)) leaves.push(linearFormLeaf(m[2], m[3], start));
    }
    return leaves;
  }

  // --- masking -------------------------------------------------------------

  const WHOLE = {
    json: (reason) => `"${marker(reason)}"`,
    url: (reason) => encodeURIComponent(marker(reason)),
    raw: (reason) => marker(reason),
  };

  /**
   * How a leaf is replaced whole by the marker for `reason`: { start, end,
   * text }. An XML value says so through its view, which knows the CDATA
   * sections it begins and ends with (see xmlValue()); any other leaf by its
   * span and its form.
   */
  const wholeEdit = (leaf, reason) =>
    leaf.view?.edit ? leaf.view.edit(0, leaf.value.length, marker(reason)) : { start: leaf.start, end: leaf.end, text: WHOLE[leaf.form](reason) };

  /**
   * The structure a string value holds, one level down: a GraphQL document
   * sent as `query`, JSON, or urlencoded fields. Its edits are in the value's
   * own coordinates, or null when it holds none of these.
   */
  function nestedEdits(value, name, live, bytes, liveOnly) {
    if (value.length > PARSE_LIMIT) return null;
    let leaves = null;
    if (words(name).includes('query') && GRAPHQL_DOCUMENT.test(value)) leaves = graphqlLeaves(value);
    else if (/^\s*[{[]/.test(value)) leaves = jsonLeaves(value);
    else if (FORM_SHAPE.test(value)) leaves = formLeaves(value);
    if (!leaves) return null;
    const edits = [];
    for (const leaf of leaves) maskLeaf(leaf, edits, true, live, bytes, liveOnly);
    return edits;
  }

  /**
   * Decide one leaf: masked whole by its name, as a card number, or as a
   * live value (`live`, from liveValues(), or null), or, for a string, in
   * parts: what a structure inside it masks, else card numbers written in
   * groups within it. Pushes edits { start, end, text, path, reason }, and
   * `live`, the value, for one the live-value rule made. With `bytes`, the
   * leaf was read from a body's bytes (see leafHit()); with `liveOnly`, the
   * live-value rule alone decides.
   */
  function maskLeaf(leaf, edits, nested, live = null, bytes = false, liveOnly = false) {
    const { value } = leaf;
    if (value === '' || MARKER.test(value)) return;
    const whole = (reason, liveValue) => edits.push({ ...wholeEdit(leaf, reason), path: leaf.path, reason, ...(liveValue !== undefined ? { live: liveValue } : {}) });
    const reason = liveOnly ? null : keyReason(leaf.name, leaf.parent, value);
    if (reason) return whole(reason);
    const cards = !liveOnly && cardsAllowed(leaf.name, leaf.parent);
    if (cards && isCardNumber(value)) return whole('card');
    const hit = live ? leafHit(live, leaf, bytes) : null;
    if (hit) return whole(hit.reason, hit.value);
    const view = leaf.view;
    if (leaf.kind !== 'string' || !view) return;
    if (!nested) {
      const inner = nestedEdits(value, leaf.name, live, bytes, liveOnly);
      if (inner) {
        for (const e of inner) {
          edits.push({
            ...viewEdit(view, e.start, e.end, e.text),
            path: `${leaf.path}>${e.path}`,
            reason: e.reason,
            ...(e.live !== undefined ? { live: e.live } : {}),
          });
        }
        return;
      }
    }
    if (cards && value.length <= FREE_TEXT_LIMIT) {
      for (const [start, end] of groupedCards(value)) {
        edits.push({ ...viewEdit(view, start, end, marker('card')), path: leaf.path, reason: 'card' });
      }
    }
  }

  /**
   * Apply edits to text: { text, changed, hits }, the hits as { path,
   * reason } of the edits applied, and `live`, the value, for those the
   * live-value rule made.
   */
  function splice(text, edits) {
    if (!edits.length) return { text, changed: false, hits: [] };
    edits.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = '';
    let at = 0;
    const hits = [];
    for (const e of edits) {
      if (e.start < at) continue; // inside one already replaced
      out += text.slice(at, e.start) + e.text;
      at = e.end;
      hits.push(e.live !== undefined ? { path: e.path, reason: e.reason, live: e.live } : { path: e.path, reason: e.reason });
    }
    out += text.slice(at);
    return { text: out, changed: out !== text, hits };
  }

  /**
   * Mask a text sent in a request body or a WebSocket frame: JSON (whatever
   * its declared type, as GraphQL clients send it as text/plain), urlencoded,
   * multipart, XML or GraphQL, by its type or by how it reads. Text that is
   * none of these, or longer than PARSE_LIMIT, gets the linear scans and the
   * live values looked for inside it. A multipart file part of a type of
   * text, as a page that appends a Blob of JSON to a FormData sends one, is
   * masked as a body of its own type, its paths under its field's name
   * (`user>$.password`). `live` is what liveValues() made, or null. Returns
   * { text, changed, masked: [{ path, reason }] }, the paths relative to the
   * body ('' for the body as a whole), and `live` on a hit of the
   * live-value rule. With `bytes`, `text` is a body's bytes, one character
   * each, and the live-value rule reads its values as the charsets it may
   * be in (see byteReadings()).
   */
  function maskText(text, mimeType = '', live = null, bytes = false) {
    const out = splice(text, textEdits(text, mimeType, liveOf(live), bytes));
    return { text: out.text, changed: out.changed, masked: out.hits };
  }

  /** maskText()'s edits, `live` already checked; with `liveOnly`, those of the live-value rule alone. */
  function textEdits(text, mimeType, live, bytes, liveOnly = false) {
    const type = String(mimeType || '').toLowerCase();
    const boundary = /^\s*multipart\/form-data\b/.test(type) ? boundaryOf(mimeType) : null;
    const parts = [];
    let leaves = null;
    if (boundary) leaves = multipartLeaves(text, boundary, false, parts);
    else if (text.length <= PARSE_LIMIT) {
      if (/^\s*application\/graphql\b/.test(type)) leaves = graphqlLeaves(text);
      else if (/json/.test(type) || /^\s*[{[]/.test(text)) leaves = jsonLeaves(text);
      else if (/xml/.test(type) || /^\s*</.test(text)) leaves = xmlLeaves(text);
      else if (/x-www-form-urlencoded/.test(type) || FORM_SHAPE.test(text)) leaves = formLeaves(text);
    }
    const edits = [];
    if (leaves) {
      for (const leaf of leaves) maskLeaf(leaf, edits, false, live, bytes, liveOnly);
    } else {
      for (const leaf of linearLeaves(text)) maskLeaf(leaf, edits, true, live, bytes, liveOnly);
      if (!liveOnly) for (const [start, end] of groupedCards(text)) edits.push({ start, end, text: marker('card'), path: '', reason: 'card' });
      if (live) liveTextEdits(text, live, edits, bytes);
    }
    for (const part of parts) {
      if (!part.text) continue;
      for (const e of textEdits(text.slice(part.start, part.end), part.type, live, bytes, liveOnly)) {
        edits.push({ ...e, start: part.start + e.start, end: part.start + e.end, path: e.path ? `${part.path}>${e.path}` : part.path });
      }
    }
    return edits;
  }

  // --- leaves, for value links --------------------------------------------
  //
  // Value links (links.js) read what a request sends with the tokenizers
  // that mask it, so that a value is found where the masker finds it.

  /** A leaf as leavesOf() gives it: what it is, where it is, and its value. */
  const leafOf = (leaf) => ({ kind: leaf.kind, name: leaf.name, parent: leaf.parent, path: leaf.path, value: leaf.value });

  /**
   * The values a request body or a WebSocket frame sends, as maskText()
   * reads it: { format, leaves }, `format` being 'multipart', 'graphql',
   * 'json', 'xml' or 'form', and each leaf { kind, name, parent, path,
   * value }, or null for text of no format, or longer than PARSE_LIMIT (a
   * multipart body is read whatever its length). With `booleans`, JSON's
   * true and false are leaves too (kind 'boolean'), and with `files`, the
   * file name of each file part (kind 'file').
   */
  function leavesOf(text, mimeType = '', { booleans = false, files = false } = {}) {
    if (typeof text !== 'string') return null;
    const type = String(mimeType || '').toLowerCase();
    const boundary = /^\s*multipart\/form-data\b/.test(type) ? boundaryOf(mimeType) : null;
    let format = null;
    let leaves = null;
    if (boundary) [format, leaves] = ['multipart', multipartLeaves(text, boundary, files)];
    else if (text.length <= PARSE_LIMIT) {
      if (/^\s*application\/graphql\b/.test(type)) [format, leaves] = ['graphql', graphqlLeaves(text)];
      else if (/json/.test(type) || /^\s*[{[]/.test(text)) [format, leaves] = ['json', jsonLeaves(text, booleans)];
      else if (/xml/.test(type) || /^\s*</.test(text)) [format, leaves] = ['xml', xmlLeaves(text)];
      else if (/x-www-form-urlencoded/.test(type) || FORM_SHAPE.test(text)) [format, leaves] = ['form', formLeaves(text)];
    }
    return leaves ? { format, leaves: leaves.map(leafOf) } : null;
  }

  /**
   * The structure a string value holds, one level down, as the masker reads
   * it there (see nestedEdits()): a GraphQL document sent as `query`, JSON,
   * or urlencoded fields. { format, leaves } as leavesOf() gives them, or
   * null when it holds none of these.
   */
  function nestedLeaves(value, name, { booleans = false } = {}) {
    if (typeof value !== 'string' || value.length > PARSE_LIMIT) return null;
    let format = null;
    let leaves = null;
    if (words(name).includes('query') && GRAPHQL_DOCUMENT.test(value)) [format, leaves] = ['graphql', graphqlLeaves(value)];
    else if (/^\s*[{[]/.test(value)) [format, leaves] = ['json', jsonLeaves(value, booleans)];
    else if (FORM_SHAPE.test(value)) [format, leaves] = ['form', formLeaves(value)];
    return leaves ? { format, leaves: leaves.map(leafOf) } : null;
  }

  const HIERARCHICAL = new Set(['http', 'https', 'ws', 'wss', 'ftp']);

  /**
   * Mask a URL: the password of its userinfo, and its query string's fields
   * by the key-name and card rules, nested JSON, GraphQL and fields
   * included, and by the live-value rule with `live`. A relative reference
   * (a :path) is read as a path and a query.
   * URLs of other schemes (data:, blob:, about:) are left as they are.
   * Returns { text, changed, hits: [{ path, reason }] }: a query field's path
   * is its name, the userinfo's is "userinfo".
   */
  function urlEdits(url, live = null) {
    if (typeof url !== 'string' || !url) return { text: url, changed: false, hits: [] };
    const edits = [];
    let pos = 0;
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url);
    if (scheme) {
      if (!HIERARCHICAL.has(scheme[1].toLowerCase())) return { text: url, changed: false, hits: [] };
      pos = scheme[0].length;
      if (url.startsWith('//', pos)) {
        const from = pos + 2;
        let to = from;
        while (to < url.length && !'/?#\\'.includes(url[to])) to += 1;
        const at = url.lastIndexOf('@', to - 1);
        const colon = at >= from ? url.indexOf(':', from) : -1;
        if (colon !== -1 && colon + 1 < at && !MARKER.test(percentView(url, colon + 1, at, false).value)) {
          edits.push({ start: colon + 1, end: at, text: encodeURIComponent(marker('password')), path: 'userinfo', reason: 'password' });
        }
        pos = to;
      }
    }
    const hash = url.indexOf('#', pos);
    const query = url.indexOf('?', pos);
    if (query !== -1 && (hash === -1 || query < hash)) {
      for (const leaf of formLeaves(url, query + 1, hash === -1 ? url.length : hash)) maskLeaf(leaf, edits, false, live);
    }
    return splice(url, edits);
  }

  /**
   * A URL with its credentials masked (see urlEdits), and with `live`, from
   * liveValues(), the live values in its query. Without them deterministic:
   * one URL always masks to the same text.
   */
  const maskUrl = (url, live = null) => urlEdits(url, liveOf(live)).text;

  /** The URLs in a Link header, each <…> masked: splice()'s result, with the hits of every URL. */
  function linkEdits(value, live) {
    const edits = [];
    const hits = [];
    for (const m of value.matchAll(/<([^>]*)>/g)) {
      const r = urlEdits(m[1], live);
      if (!r.changed) continue;
      edits.push({ start: m.index + 1, end: m.index + 1 + m[1].length, text: r.text, path: '', reason: r.hits[0]?.reason ?? 'password' });
      hits.push(...r.hits);
    }
    return { ...splice(value, edits), hits };
  }

  /** Basic credentials with the password masked: Basic base64(user:[masked:password]), or null when the value is not that. */
  function maskBasic(value) {
    const m = /^(\s*basic\s+)([A-Za-z0-9+/]+={0,2})(\s*)$/i.exec(value);
    if (!m) return null;
    let decoded;
    try {
      decoded = root.atob(m[2]);
    } catch {
      return null;
    }
    const colon = decoded.indexOf(':');
    const secret = colon === -1 ? decoded : decoded.slice(colon + 1);
    if (!secret || MARKER.test(secret)) return null;
    return m[1] + root.btoa(decoded.slice(0, colon + 1) + marker('password')) + m[3];
  }

  /** Headers whose values are URLs, request and response, masked as URLs. */
  const URL_HEADERS = new Set([':path', 'referer', 'origin', 'location', 'content-location', 'link']);
  /** Standard request headers. The key-name rule reads only the names of others, such as X-OTP. */
  const STANDARD_HEADERS = new Set([
    'a-im', 'accept', 'accept-charset', 'accept-datetime', 'accept-encoding', 'accept-language', 'access-control-request-headers',
    'access-control-request-method', 'alt-used', 'attribution-reporting-eligible', 'authorization', 'cache-control', 'cdn-loop',
    'connection', 'content-disposition', 'content-encoding', 'content-language', 'content-length', 'content-location', 'content-md5',
    'content-range', 'content-type', 'cookie', 'date', 'device-memory', 'dnt', 'downlink', 'dpr', 'early-data', 'ect', 'expect',
    'forwarded', 'from', 'host', 'http2-settings', 'if-match', 'if-modified-since', 'if-none-match', 'if-range', 'if-unmodified-since',
    'keep-alive', 'last-event-id', 'link', 'max-forwards', 'origin', 'ping-from', 'ping-to', 'pragma', 'prefer', 'priority',
    'proxy-authorization', 'purpose', 'range', 'referer', 'rtt', 'save-data', 'service-worker', 'service-worker-navigation-preload', 'te',
    'trailer', 'transfer-encoding', 'upgrade', 'upgrade-insecure-requests', 'user-agent', 'via', 'viewport-width', 'want-digest', 'warning',
    'width', 'x-api-key', 'x-auth-token', 'x-client-data', 'x-csrf-token', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
    'x-http-method-override', 'x-real-ip', 'x-requested-with', 'x-xsrf-token',
  ]);
  /** The netcapture server's secret, which is always redacted, whatever the settings (see capture.js). */
  const SECRET_HEADER = 'x-netcapture-secret';

  /**
   * What an entry lists in _masked: { at, reason } items, each once, at most
   * MAX_MASKED. add() takes the live value of a hit of the live-value rule
   * too, which it tells onLive(value, at).
   */
  function maskedList(existing, onLive = null) {
    const items = [];
    const seen = new Set();
    const add = (at, reason, live) => {
      if (live !== undefined && onLive) onLive(live, at);
      const key = `${at}\n${reason}`;
      if (seen.has(key) || items.length >= MAX_MASKED) return;
      seen.add(key);
      items.push({ at, reason });
    };
    if (Array.isArray(existing)) for (const item of existing) if (item && typeof item.at === 'string') add(item.at, item.reason);
    return { items, add };
  }

  const joinAt = (prefix, path) => (path ? `${prefix}:${path}` : prefix);

  /**
   * Mask a list of HAR headers in place. Request headers get every rule, the
   * live-value rule on their whole values among them; response headers only
   * the URL rules (Location, Content-Location, Link), with the live-value
   * rule in their URLs as in a request's: a redirect that keeps the query,
   * as a trailing slash or https added does, repeats what the request sent.
   * Resolves to whether a value changed.
   */
  function maskHeaders(headers, prefix, masked, request, live = null) {
    if (!Array.isArray(headers)) return false;
    let changed = false;
    for (const header of headers) {
      if (!header || typeof header.name !== 'string' || typeof header.value !== 'string') continue;
      const name = header.name.toLowerCase();
      const at = `${prefix}:${name}`;
      let value = header.value;
      if (name.includes(SECRET_HEADER)) {
        value = '[redacted]';
      } else if (value === '' || value === '[redacted]') {
        continue;
      } else if (URL_HEADERS.has(name)) {
        const r = name === 'link' ? linkEdits(value, live) : urlEdits(value, live);
        value = r.text;
        for (const hit of r.hits) masked.add(at, hit.reason, hit.live);
      } else if (!request) {
        continue;
      } else {
        if (name === 'authorization' || name === 'proxy-authorization') {
          const basic = maskBasic(value);
          if (basic != null) {
            value = basic;
            masked.add(at, 'password');
          }
        } else if (!STANDARD_HEADERS.has(name) && !name.startsWith(':') && !name.startsWith('sec-') && !MARKER.test(value)) {
          const reason = keyReason(name, '', value) ?? (cardsAllowed(name, '') && isCardNumber(value.trim()) ? 'card' : null);
          if (reason) {
            value = marker(reason);
            masked.add(at, reason);
          }
        }
        const hit = live && value === header.value && !MARKER.test(value) ? liveHit(live, value) : null;
        if (hit) {
          value = marker(hit.reason);
          masked.add(at, hit.reason, hit.value);
        }
      }
      if (value !== header.value) {
        header.value = value;
        changed = true;
      }
    }
    return changed;
  }

  /** The byte length of text as UTF-8. */
  function utf8Length(text) {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
        n += 4;
        i += 1;
      } else n += 3;
    }
    return n;
  }

  /** decodeURIComponent, or the text as it is when it is not valid percent-encoding: how capture.js reads form parameters. */
  function decodeComponent(text) {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  }

  /** The raw name=value pairs of urlencoded text, empty ones left out, as capture.js and URLSearchParams count them. */
  const rawPairs = (text) =>
    text
      .split('&')
      .filter(Boolean)
      .map((pair) => {
        const eq = pair.indexOf('=');
        return eq === -1 ? { name: pair, value: '' } : { name: pair.slice(0, eq), value: pair.slice(eq + 1) };
      });

  /**
   * A list of parameters (HAR queryString or postData.params) brought in
   * line with masked urlencoded text: each pair the masking changed is read
   * again from the masked text, its name and its value decoded by `decode`,
   * and the others are kept as they were recorded. The name counts as much
   * as the value: a JSON or XML body sent as urlencoded, as jQuery sends
   * one by default, is a single pair whose name is the whole body.
   */
  function syncParams(params, before, after, decode) {
    const old = rawPairs(before);
    const now = rawPairs(after);
    if (old.length !== now.length || params.length !== now.length) return now.map((p) => ({ name: decode(p.name), value: decode(p.value) }));
    return params.map((param, i) =>
      old[i].name === now[i].name && old[i].value === now[i].value ? param : { ...param, name: decode(now[i].name), value: decode(now[i].value) },
    );
  }

  const queryOf = (url) => {
    const q = url.indexOf('?');
    if (q === -1) return '';
    const hash = url.indexOf('#', q);
    return url.slice(q + 1, hash === -1 ? url.length : hash);
  };
  const decodeQueryPart = (text) => percentView(text, 0, text.length, true).value;

  /**
   * The live value text holds anywhere, in any form it was made ready in
   * (see liveValues()), its charsets' bytes included, as text decoded from
   * a file's bytes may hold it; or null.
   */
  function liveIn(text, live) {
    for (const [form, hit] of live.exact) if (text.includes(form)) return hit;
    for (const { form, hit } of live.text) if (text.includes(form)) return hit;
    for (const { bytes, hit } of live.bytes) if (text.includes(bytes)) return hit;
    return null;
  }

  /**
   * What the masker reads a value through, when text holds one: JSON's and
   * GraphQL's escapes (\\), a URL's (% and, for a space, +), XML's and a
   * form's references (&), XML's CDATA sections and comments (<), and the
   * tabs and line breaks XML reads as spaces.
   */
  const ESCAPING = /[\\%+&<\t\n\r]/;

  /**
   * The escapes a reading of the masker takes for a character, which
   * escapeAt() reads where one may begin: %XX and escape()'s %uXXXX (1, 2),
   * JSON's and GraphQL's (\u{X}, \uXXXX, and a backslash before one of
   * `"\/bfnrt`: 3, 4, 5), and XML's references (&#N;, &#xH;, &name;: 6, 7,
   * 8); and what has a reading take text across what lies between, or one
   * character for another: XML's comments, CDATA sections and processing
   * instructions, and the characters 0x80 to 0x9F, which windows-1252
   * reads as its letters and signs. Read from the left, as the readings
   * read them, none is inside another.
   */
  const ESCAPE_AT = /%(?:u([0-9A-Fa-f]{4})|([0-9A-Fa-f]{2}))|\\(?:u\{([0-9A-Fa-f]{1,6})\}|u([0-9A-Fa-f]{4})|(["\\/bfnrt]))|&(?:#0*(\d{1,7})|#[xX]0*([0-9A-Fa-f]{1,6})|([A-Za-z_:][\w.:-]{0,63}));|<!--|<!\[CDATA\[|<\?|[\x80-\x9f]/y;
  // What an escape reads as when it is not one character it says: a byte
  // above 0x7F, read as part of a character in UTF-8 or as one in a legacy
  // charset; any one character (a reference to a name XML does not define,
  // see wildHit()); markup; a character windows-1252 reads as another.
  const ANY_BYTE = 1;
  const ANY_CHARACTER = 2;
  const MARKUP = 3;
  const CP1252_BYTE = 4;

  /** The escape escapeAt() read last: what it reads as (`char`: a character, a kind above, or null when no reading takes it for one), whether it is JSON's or GraphQL's, and where it ends. */
  const unit = { char: null, json: false, end: 0 };

  /**
   * Whether an escape begins at text[at], read into `unit`: %XX and JSON's
   * short escapes, the most common, here, the rest by ESCAPE_AT.
   */
  function escapeAt(text, at) {
    const c = text.charCodeAt(at);
    if (c === 37) {
      if (hexAt(text, at, text.length)) {
        const byte = (hexDigit(text.charCodeAt(at + 1)) << 4) | hexDigit(text.charCodeAt(at + 2));
        unit.char = byte < 0x80 ? String.fromCharCode(byte) : ANY_BYTE;
        unit.json = false;
        unit.end = at + 3;
        return true;
      }
      if (text.charCodeAt(at + 1) !== 117) return false;
    } else if (c === 92) {
      const e = text[at + 1];
      if (e === undefined) return false;
      if (e !== 'u') {
        if (!Object.prototype.hasOwnProperty.call(JSON_ESCAPES, e)) return false;
        unit.char = JSON_ESCAPES[e];
        unit.json = true;
        unit.end = at + 2;
        return true;
      }
    } else if (c !== 38 && c !== 60 && (c < 0x80 || c > 0x9f)) {
      return false;
    }
    ESCAPE_AT.lastIndex = at;
    const m = ESCAPE_AT.exec(text);
    if (!m) return false;
    unit.json = m[3] !== undefined || m[4] !== undefined || m[5] !== undefined;
    unit.end = at + m[0].length;
    if (m[1] !== undefined) unit.char = String.fromCharCode(parseInt(m[1], 16));
    else if (m[3] !== undefined) unit.char = codePoint(parseInt(m[3], 16));
    else if (m[4] !== undefined) unit.char = String.fromCharCode(parseInt(m[4], 16));
    else if (m[6] !== undefined) unit.char = codePoint(parseInt(m[6], 10));
    else if (m[7] !== undefined) unit.char = codePoint(parseInt(m[7], 16));
    else if (m[8] !== undefined) unit.char = XML_NAMED.get(m[8]) ?? ANY_CHARACTER;
    else unit.char = m[0][0] === '<' ? MARKUP : CP1252_BYTE;
    return true;
  }

  /** What text[at] reads as: what an escape there reads as (see escapeAt()), the character itself, or '' at the end. */
  function readAt(text, at) {
    if (at >= text.length) return '';
    return escapeAt(text, at) ? unit.char : text[at];
  }

  /** The value of a hex digit's character code (see isHex()). */
  const hexDigit = (c) => (c <= 57 ? c - 48 : (c | 32) - 87);

  const ASCII_ALNUM = /^[0-9A-Za-z]$/;
  /** What a JSON escape is of in text a JSON string holds, which the masker reads as XML too: what begins markup, a reference or a name. */
  const XML_SYNTAX = /^[<!?\[\]\-:._&#;]$/;
  /** A reference begun before, which a semicolon read from an escape would end. */
  const OPEN_REFERENCE = /&(?:#[xX]?)?[\w.:-]{0,64}$/;
  /** An escape a later reading makes of a character an earlier one read and what follows it as it is: %XX or %uXXXX after %, uXXXX after \\, a numeric reference after &. */
  const NESTED_PERCENT = /[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}/y;
  const NESTED_JSON = /u([0-9A-Fa-f]{4})/y;
  const NESTED_REFERENCE = /#(?:0*(\d{1,7})|[xX]0*([0-9A-Fa-f]{1,6}));/y;
  const stickyAt = (re, text, at) => {
    re.lastIndex = at;
    return re.exec(text);
  };

  /**
   * Whether `char`, what such an escape reads as, could be part of a typed
   * value, `values` as readsAsTyped() has them: one of their units, or an
   * ASCII character that begins or ends another escape, or is a letter or
   * a digit. Markup and names: none of these is read before XML is.
   */
  function nestedReadsAsTyped(char, values) {
    if (char === null) return false;
    for (let i = 0; i < char.length; i++) if (values.units.has(char[i])) return true;
    const c = char.charCodeAt(0);
    return c < 128 && (values.ascii[c] === 1 || values.ascii[c] === 2);
  }

  /**
   * Whether the escape escapeAt() read last, at text[at], could be part of
   * a typed value as some reading of the masker gives it (see
   * mayHoldLive()), `values` the shortest values as shortestValues has
   * them: the UTF-16 units they hold (`units`) and whether one is above
   * 0x7F (`wide`). It could when
   * what it reads as is one of those units, or any character, or a byte
   * above 0x7F where a value has one; a letter or a digit, which can be
   * part of an escape read later (%4 then JSON's escape of 1 is %41 once
   * JSON is read); and what begins or ends another escape there: the first
   * character of one followed by what one needs (% by a hex digit or u, \
   * by u or \, or by one of `"\/bfnrt` that reads as a unit of the values,
   * & by #), or the last character of one begun before it (# after &, ;
   * after &#65 or &name, { after \u, } after \u{41); or, in a stored JSON
   * string (`xmlAfterJson`), whose JSON escapes are read before XML is,
   * what XML reads markup, a reference or a name from. Comments and
   * processing instructions join text, and names XML does not define read
   * as any character, only in what the masker reads as XML, text that
   * begins with < or is a JSON string (`xml`); CDATA sections in any text.
   */
  function readsAsTyped(text, at, values, xml, xmlAfterJson) {
    const { char, json, end } = unit;
    if (char === null) return false;
    if (char === MARKUP) return xml || text.startsWith('<![CDATA[', at);
    if (char === ANY_CHARACTER) return xml;
    if (char === ANY_BYTE || char === CP1252_BYTE) return values.wide;
    for (let i = 0; i < char.length; i++) if (values.units.has(char[i])) return true;
    if (char.charCodeAt(0) > 0x7f) return false;
    if (ASCII_ALNUM.test(char)) return true;
    const before = () => text.slice(Math.max(0, at - 72), at);
    switch (char) {
      case '%': {
        const m = stickyAt(NESTED_PERCENT, text, end);
        if (!m) return false;
        const code = parseInt(m[0][0] === 'u' ? m[0].slice(1) : m[0], 16);
        if (m[0][0] !== 'u' && code >= 0x80) return values.wide;
        return nestedReadsAsTyped(String.fromCharCode(code), values);
      }
      case '\\': {
        const after = readAt(text, end);
        if (after === '\\') return true;
        if (after === 'u') {
          if (text[end] !== 'u') return false;
          if (text[end + 1] === '{') return true;
          const m = stickyAt(NESTED_JSON, text, end);
          return m !== null && nestedReadsAsTyped(String.fromCharCode(parseInt(m[1], 16)), values);
        }
        const read = typeof after === 'string' && Object.prototype.hasOwnProperty.call(JSON_ESCAPES, after) ? JSON_ESCAPES[after] : null;
        return read !== null && values.units.has(read);
      }
      case '&': {
        const after = readAt(text, end);
        if (after === '#') {
          const m = text[end] === '#' ? stickyAt(NESTED_REFERENCE, text, end) : null;
          return m === null || nestedReadsAsTyped(codePoint(m[1] !== undefined ? parseInt(m[1], 10) : parseInt(m[2], 16)), values);
        }
        return json && xmlAfterJson && typeof after === 'string' && /^[A-Za-z_:]$/.test(after);
      }
      case '#':
        return text[at - 1] === '&';
      case ';':
        return OPEN_REFERENCE.test(before());
      case '{':
        return before().endsWith('\\u');
      case '}':
        return /\\u\{[0-9A-Fa-f]*$/.test(before());
      default:
        return json && xmlAfterJson && XML_SYNTAX.test(char);
    }
  }

  /**
   * By each `live` (liveValues()): the shortest of its values, as they are
   * and trimmed, none of which holds another (`list`); the UTF-16 units
   * they hold, whether one is above 0x7F, and whether one holds white space
   * or a control character; and what readsAsTyped() says of an escape
   * that reads as each ASCII character (`ascii`): 0 never, 1 always, 2 it
   * depends on what is around it, 3 when it is JSON's in a stored JSON
   * string.
   */
  const shortestValues = new WeakMap();
  const SPACE_OR_CONTROL = /[\s\x00-\x1f\x7f]/;
  /** Where an escape may begin (see escapeAt()). */
  const ESCAPE_START = /[%\\&<\x80-\x9f]/g;

  /**
   * Whether maskStored(text, live) could find a live value in `text`:
   * false only when it cannot, so that a caller with many texts to mask,
   * as the page agent has of what a page stores, may leave the others as
   * they are, and miss nothing the masker would find. Each value holds one
   * of the shortest values (see shortestValues), and a reading that holds
   * a value holds one of those, each of whose characters is one of the
   * text's as it is, or one an escape reads as. When none of the escapes
   * in the text could be part of one (see readsAsTyped()), it holds one
   * only as it is, between characters as they are. White space is read
   * from other characters (+, a carriage return, a tab in XML): for a
   * value that holds some, text that holds none of what escapes a value
   * (ESCAPING) reads only as itself. One linear pass over the text either
   * way, its escapes read one by one, which costs a tenth of what the
   * masker does, or less. Not for the bytes of a body (maskText()'s
   * `bytes`), which it also reads in other charsets, nor for a body of a
   * type.
   */
  function mayHoldLive(text, live) {
    const ready = liveOf(live);
    if (!ready || typeof text !== 'string') return false;
    let values = shortestValues.get(ready);
    if (!values) {
      const all = new Set();
      for (const { value } of ready.exact.values()) for (const v of typedForms(value)) if (v.length >= LIVE_MIN) all.add(v);
      const list = [];
      for (const v of [...all].sort((a, b) => a.length - b.length)) if (!list.some((s) => v.includes(s))) list.push(v);
      const units = new Set(list.join(''));
      const ascii = new Uint8Array(128);
      for (let c = 0; c < 128; c++) {
        const ch = String.fromCharCode(c);
        ascii[c] = units.has(ch) || ASCII_ALNUM.test(ch) ? 1 : '%\\&#;{}'.includes(ch) ? 2 : XML_SYNTAX.test(ch) ? 3 : 0;
      }
      values = { list, units, ascii, wide: [...units].some((u) => u.charCodeAt(0) > 0x7f), spaced: list.some((v) => SPACE_OR_CONTROL.test(v)) };
      shortestValues.set(ready, values);
    }
    if (values.list.some((s) => text.includes(s))) return true;
    if (values.spaced) return ESCAPING.test(text);
    const xml = /^\s*[<"]/.test(text);
    const xmlAfterJson = /^\s*"/.test(text);
    const { ascii } = values;
    ESCAPE_START.lastIndex = 0;
    while (ESCAPE_START.test(text)) {
      const at = ESCAPE_START.lastIndex - 1;
      if (!escapeAt(text, at)) continue;
      const { char, end } = unit;
      // The most common, a character none of the values holds, nor any escape: no more to look at.
      const kind = typeof char === 'string' && char.length === 1 && char.charCodeAt(0) < 128 ? ascii[char.charCodeAt(0)] : -1;
      if (kind === 1 || (kind === 3 && unit.json && xmlAfterJson) || ((kind === 2 || kind === -1) && readsAsTyped(text, at, values, xml, xmlAfterJson))) return true;
      ESCAPE_START.lastIndex = end;
    }
    return false;
  }

  // --- what a page stores -------------------------------------------------
  //
  // A page that keeps what a credential field holds in its storage at each
  // input stores each state of it, written as the page writes a value: as
  // it is, URI-encoded, or as JSON.stringify() writes it, quotes and all,
  // as a useLocalStorage-style hook does. The page agent masks what a page
  // stores by every state a credential field of its document held
  // (page/agent.js), and the worker by those of the last minute
  // (activity.js), both through storedReason() and maskStored().

  /** By each `live` (liveValues()), the length of its longest value. */
  const longestLive = new WeakMap();

  /**
   * A stored value read whole, in each way a page writes a value whole: as
   * it is, trimmed, and when it is written so, as the string a JSON string
   * holds (JSON.stringify(), quotes and all), as JSON-escaped text without
   * its quotes, and URI-encoded, with %20 or + for its spaces; each of those
   * trimmed too. Only as it is and trimmed when, trimmed, it is longer than
   * any value of `longest` characters written so: at most 9 characters for
   * each of a value's (%XX for each of its UTF-8 bytes), in quotes.
   */
  function wholeReadings(value, longest) {
    const s = value.trim();
    if (s.length > 9 * longest + 2) return [value, s];
    const readings = new Set([value, s]);
    const read = (decode) => {
      try {
        const r = decode();
        if (typeof r === 'string') readings.add(r).add(r.trim());
      } catch {
        // Not written so.
      }
    };
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) read(() => JSON.parse(s));
    if (s.includes('\\')) read(() => JSON.parse(`"${s}"`));
    if (s.includes('%')) read(() => decodeURIComponent(s));
    if (s.includes('+')) read(() => decodeURIComponent(s.replace(/\+/g, ' ')));
    return readings;
  }

  /**
   * The reason a value a page stored is masked for whole, or null: when it
   * is, read whole in a way a page writes a value (see wholeReadings()), a
   * live value (`live`, from liveValues()), or, with `states`, a Map from
   * values to their reasons, one of those however short, as the page agent
   * keeps every state a credential field of its document held: those of
   * LIVE_MIN characters or more are to be live values too.
   */
  function storedReason(value, live, states = null) {
    if (typeof value !== 'string' || !value) return null;
    const ready = liveOf(live);
    if (!ready && !states?.size) return null;
    let longest = ready ? longestLive.get(ready) : 0;
    if (longest === undefined) {
      longest = 0;
      for (const hit of ready.exact.values()) longest = Math.max(longest, hit.value.length);
      longestLive.set(ready, longest);
    }
    for (const reading of wholeReadings(value, Math.max(longest, LIVE_MIN - 1))) {
      const reason = states?.get(reading) ?? ready?.exact.get(reading)?.reason;
      if (reason) return reason;
    }
    return null;
  }

  /** Where an escape ends that a reading takes as one character: %XX, \\uXXXX, or JSON's \\n and the like. */
  const ESCAPE_END = /(?:%[0-9A-Fa-f]{2}|\\u[0-9A-Fa-f]{4}|\\[bfnrt])$/;
  /** By each `live` (liveValues()), its values of at least LIVE_TEXT_MIN characters, as typedForms() has them: { shortest, all }. */
  const typedValues = new WeakMap();

  /**
   * A live value of at least LIVE_TEXT_MIN characters that `text` holds as
   * typed between characters that are neither letters nor digits, an
   * escape before it counting as neither (`%3D`, `\\n`), as text of no
   * format is read (see liveTextEdits()), wherever it is: its hit, or null.
   * Looked for only when the text holds one of the shortest, which each of
   * the others holds, so that a text that holds none costs a look for each
   * of those.
   */
  function liveLeft(text, live) {
    let typed = typedValues.get(live);
    if (!typed) {
      const all = new Map();
      for (const hit of live.exact.values()) for (const v of typedForms(hit.value)) if (v.length >= LIVE_TEXT_MIN && !all.has(v)) all.set(v, hit);
      const shortest = [];
      for (const v of [...all.keys()].sort((a, b) => a.length - b.length)) if (!shortest.some((s) => v.includes(s))) shortest.push(v);
      typed = { shortest, all: [...all] };
      typedValues.set(live, typed);
    }
    const found = typed.shortest.filter((s) => text.includes(s));
    if (!found.length) return null;
    for (const [v, hit] of typed.all) {
      if (!found.some((s) => v.includes(s))) continue;
      for (let i = text.indexOf(v); i !== -1; i = text.indexOf(v, i + 1)) {
        const end = i + v.length;
        const before = i === 0 || !ALNUM.test(text[i - 1]) || ESCAPE_END.test(text.slice(Math.max(0, i - 6), i));
        if (before && (end === text.length || !ALNUM.test(text[end]))) return hit;
      }
    }
    return null;
  }

  /**
   * A value a page stored, masked in parts as a request body of no type is
   * (see maskText()), by `live` (liveValues()) too; a JSON string, as
   * JSON.stringify() writes a value, by what it holds read so, JSON, a
   * form or text, where that is written in it. Returns { text }, what was
   * found masked and the rest of its bytes as they were, or null when
   * nothing was; or { masked: reason } when what is left still holds a live
   * value as typed (see liveLeft()), deeper than the masker reads, in a
   * key, or in XML inside a JSON leaf, where a request body would keep it.
   * With `liveOnly`, by the live values alone, as the page agent masks
   * before the worker masks the rest: the names of credentials and card
   * numbers, which cost the most to look for, are the worker's.
   */
  function maskStored(value, live, { liveOnly = false } = {}) {
    if (typeof value !== 'string') return null;
    const ready = liveOf(live);
    const leaves = value.length <= PARSE_LIMIT && /^\s*"/.test(value) ? jsonLeaves(value) : null;
    const edits =
      leaves?.length === 1
        ? textEdits(leaves[0].value, '', ready, false, liveOnly).map((e) => ({ ...e, ...viewEdit(leaves[0].view, e.start, e.end, e.text) }))
        : textEdits(value, '', ready, false, liveOnly);
    const out = splice(value, edits);
    const left = ready && liveLeft(out.text, ready);
    if (left) return { masked: left.reason };
    return out.changed ? { text: out.text } : null;
  }

  /** Types of text: text/*, and JSON, XML, urlencoded forms and GraphQL, also as a suffix (application/soap+xml). */
  const TEXT_TYPE = /^\s*(?:text\/|[\w.+-]+\/(?:[\w.+-]*\+)?(?:json|xml|x-www-form-urlencoded|graphql)\s*(?:;|$))/i;

  /**
   * Mask a request body (HAR postData) in place. Returns the masked byte
   * length, or null when nothing changed or the body was left out whole: a
   * binary body that holds a live value (`live`) keeps no text, and says
   * `_masked: 'whole'`, its size as it was sent.
   */
  function maskPostData(post, masked, live = null) {
    const base64 = post._encoding === 'base64';
    let text = post.text;
    if (base64) {
      try {
        text = root.atob(text);
      } catch {
        return null;
      }
      // Of binary bodies, a multipart form's text fields and its file parts
      // of a type of text are read, and a body whose type says it is text,
      // as a page in a legacy charset sends one: its bytes as one character
      // each, which leaves ASCII as it is in the charsets that keep it
      // (ISO-8859-1, windows-1252, Shift_JIS). Any binary body is searched
      // for the live values' bytes.
      const textual = boundaryOf(post.mimeType) || TEXT_TYPE.test(post.mimeType || '');
      const r = textual ? maskText(text, post.mimeType, live, true) : { text, changed: false, masked: [] };
      const found = live ? live.bytes.find((b) => r.text.includes(b.bytes)) : null;
      for (const hit of r.masked) masked.add(joinAt('body', hit.path), hit.reason, hit.live);
      if (found) {
        post.text = '';
        delete post._encoding;
        delete post.params;
        post._masked = 'whole';
        masked.add('body', found.hit.reason, found.hit.value);
        return null;
      }
      if (!r.changed) return null;
      post.text = root.btoa(r.text);
      return r.text.length;
    }
    const r = maskText(text, post.mimeType, live);
    // A multipart form's file parts that are not text are not read, as a
    // binary body is not: one that holds a live value leaves the body out
    // whole, as it would were the body binary.
    const boundary = live ? boundaryOf(post.mimeType) : null;
    const parts = [];
    if (boundary) multipartLeaves(r.text, boundary, false, parts);
    const found = parts.reduce((hit, part) => hit ?? (part.text ? null : liveIn(r.text.slice(part.start, part.end), live)), null);
    for (const hit of r.masked) masked.add(joinAt('body', hit.path), hit.reason, hit.live);
    if (found) {
      post.text = '';
      delete post.params;
      post._masked = 'whole';
      masked.add('body', found.reason, found.value);
      return null;
    }
    if (!r.changed) return null;
    if (Array.isArray(post.params)) post.params = syncParams(post.params, text, r.text, decodeComponent);
    post.text = r.text;
    return utf8Length(r.text);
  }

  /**
   * A response body's values that are, whole, a live value (`live`, from
   * liveValues()), masked: the leaves of JSON (by its type, or by how it
   * reads unless it is HTML), urlencoded or XML text of at most PARSE_LIMIT
   * characters, as an API that echoes what it was sent gives a password or
   * a code back. Nothing else of a response is masked by its body: a page
   * that shows a secret back in its text keeps it. splice()'s result, or
   * null when the text is none of these.
   */
  function echoEdits(text, mimeType, live) {
    if (text.length > PARSE_LIMIT) return null;
    const type = String(mimeType || '').toLowerCase();
    let leaves = null;
    if (/json/.test(type) || (!/html/.test(type) && /^\s*[{[]/.test(text))) leaves = jsonLeaves(text);
    else if (/xml/.test(type)) leaves = xmlLeaves(text);
    else if (/x-www-form-urlencoded/.test(type)) leaves = formLeaves(text);
    if (!leaves) return null;
    const edits = [];
    for (const leaf of leaves) {
      if (leaf.value === '' || MARKER.test(leaf.value)) continue;
      const hit = leafHit(live, leaf);
      if (hit) edits.push({ ...wholeEdit(leaf, hit.reason), path: leaf.path, reason: hit.reason, live: hit.value });
    }
    return splice(text, edits);
  }

  /**
   * Mask a response body (HAR content) in place by echoEdits(), its sizes
   * with it: content.size, and bodySize and the Content-Length header where
   * they gave the body's length as it was, go down by what the masking took
   * out, so that the length of what was masked cannot be read from them.
   */
  function maskResponseBody(response, masked, live) {
    const content = response.content;
    if (!content || typeof content.text !== 'string' || !content.text || content.encoding === 'base64') return;
    const r = echoEdits(content.text, content.mimeType, live);
    if (!r?.changed) return;
    const less = utf8Length(content.text) - utf8Length(r.text);
    for (const hit of r.hits) masked.add(joinAt('response.body', hit.path), hit.reason, hit.live);
    const was = content.size;
    content.text = r.text;
    if (typeof was === 'number' && was > 0) content.size = Math.max(0, was - less);
    if (typeof was !== 'number' || was <= 0) return;
    if (response.bodySize === was) response.bodySize = content.size;
    for (const header of Array.isArray(response.headers) ? response.headers : []) {
      if (String(header?.name).toLowerCase() !== 'content-length' || header.value !== String(was)) continue;
      header.value = String(content.size);
      masked.add('response.header:content-length', 'length');
      if (response.headersSize > 0) response.headersSize = headersSize(response.headers);
    }
  }

  /** The HAR header block size capture.js approximates, from the masked headers. */
  const headersSize = (headers) => headers.reduce((sum, h) => sum + String(h.name).length + String(h.value).length + 4, 0) + 2;

  function maskUrlField(holder, key, at, masked, live = null) {
    if (!holder || typeof holder[key] !== 'string') return false;
    const r = urlEdits(holder[key], live);
    if (!r.changed) return false;
    holder[key] = r.text;
    for (const hit of r.hits) masked.add(at, hit.reason, hit.live);
    return true;
  }

  /**
   * Mask a HAR entry in place, and record what was masked in its _masked
   * (kept with what it listed already). Returns the entry.
   *
   *   request.url and queryString, the userinfo password included; request
   *   headers (Basic credentials, :path and Referer as URLs, non-standard
   *   names by the key-name rule); request.postData, its params, bodySize and
   *   the Content-Length header; response Location, Content-Location and
   *   Link, and redirectURL; _initiator's URL and stack frame URLs;
   *   _target.url; and the frames a WebSocket sent, unless `frames` is false
   *   (capture.js masks each on its own, before it is clipped).
   *
   * With `live`, from liveValues(), the live-value rule applies to all of
   * these too, and to the values of a response body that are one whole
   * (see maskResponseBody()), and onLive(value, at) is told each live value
   * that masked something, and where.
   */
  function maskEntry(entry, { frames = true, live = null, onLive = null } = {}) {
    if (!entry || typeof entry !== 'object') return entry;
    live = liveOf(live);
    const masked = maskedList(entry._masked, typeof onLive === 'function' ? onLive : null);
    const request = entry.request;
    if (request && typeof request === 'object') {
      if (typeof request.url === 'string') {
        const before = request.url;
        const r = urlEdits(before, live);
        if (r.changed) {
          request.url = r.text;
          for (const hit of r.hits) masked.add(joinAt('url', hit.path), hit.reason, hit.live);
          if (Array.isArray(request.queryString)) request.queryString = syncParams(request.queryString, queryOf(before), queryOf(r.text), decodeQueryPart);
        }
      }
      let headersChanged = maskHeaders(request.headers, 'header', masked, true, live);
      const post = request.postData;
      if (post && typeof post.text === 'string' && post.text) {
        const bytes = maskPostData(post, masked, live);
        if (bytes != null) {
          request.bodySize = bytes;
          for (const header of Array.isArray(request.headers) ? request.headers : []) {
            if (String(header?.name).toLowerCase() !== 'content-length' || header.value === String(bytes)) continue;
            header.value = String(bytes);
            headersChanged = true;
            masked.add('header:content-length', 'length');
          }
        }
      }
      if (headersChanged && Array.isArray(request.headers) && request.headersSize > 0) request.headersSize = headersSize(request.headers);
    }
    const response = entry.response;
    if (response && typeof response === 'object') {
      if (maskHeaders(response.headers, 'response.header', masked, false, live) && response.headersSize > 0) response.headersSize = headersSize(response.headers);
      maskUrlField(response, 'redirectURL', 'response.redirectURL', masked, live);
      if (live) maskResponseBody(response, masked, live);
    }
    const initiator = entry._initiator;
    if (initiator && typeof initiator === 'object') {
      maskUrlField(initiator, 'url', 'initiator', masked, live);
      // The stack and the async stacks it continues: frames, then each parent.
      for (let stack = initiator.stack; stack && typeof stack === 'object'; stack = stack.parent) {
        for (const frame of Array.isArray(stack.callFrames) ? stack.callFrames : []) maskUrlField(frame, 'url', 'initiator', masked, live);
      }
    }
    maskUrlField(entry._target, 'url', 'target', masked, live);
    if (frames && Array.isArray(entry._webSocketMessages)) {
      entry._webSocketMessages.forEach((message, i) => {
        const r = maskFrame(message, live);
        if (!r) return;
        message.data = r.text;
        for (const hit of r.masked) masked.add(joinAt(`frame:${i}`, hit.path), hit.reason, hit.live);
      });
    }
    if (masked.items.length) entry._masked = masked.items;
    return entry;
  }

  /**
   * Mask a WebSocket frame as HAR _webSocketMessages has it, { type, opcode,
   * data }: only a text frame the page sent, with `live` by the live-value
   * rule too. Returns maskText()'s result when something was masked, else
   * null.
   */
  function maskFrame(message, live = null) {
    if (!message || message.type !== 'send' || typeof message.data !== 'string' || !message.data) return null;
    if (message.opcode != null && message.opcode !== 1) return null;
    const r = maskText(message.data, '', live);
    return r.changed ? r : null;
  }

  root.netcaptureMask = Object.freeze({
    RULES,
    MAX_MASKED,
    PARSE_LIMIT,
    LIVE_MIN,
    marker,
    words,
    keyReason,
    isCardNumber,
    cardStart,
    cardsAllowed,
    cardIn,
    liveValues,
    mayHoldLive,
    storedReason,
    maskStored,
    leavesOf,
    nestedLeaves,
    maskUrl,
    maskText,
    maskFrame,
    maskEntry,
  });
})(globalThis);
