// The credential masker in mask.js, loaded as the classic script it is, into
// a context of its own through node:vm, as a content script would get it:
// it may use nothing but the language and the atob and btoa it is given.
//
//   node extension/tests/mask.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({ atob, btoa });
vm.runInContext(readFileSync(new URL('../mask.js', import.meta.url), 'utf8'), context, { filename: 'mask.js' });
const M = context.netcaptureMask;

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the events, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the events before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

/** Objects made inside the vm context have its prototypes: compare them as JSON. */
const plain = (value) => JSON.parse(JSON.stringify(value));
const same = (actual, expected, message) => assert.deepEqual(plain(actual), expected, message);
/** maskText's text, for a body of `type`. */
const masked = (text, type = '') => M.maskText(text, type).text;
const PW = '[masked:password]';
const PW_URL = '%5Bmasked%3Apassword%5D';

/** A number of `length` digits starting with `prefix` that passes the Luhn check. */
function luhnNumber(prefix, length) {
  let body = prefix.padEnd(length - 1, '7');
  for (let check = 0; check < 10; check++) {
    const candidate = body + check;
    let sum = 0;
    for (let i = candidate.length - 1, double = false; i >= 0; i--, double = !double) {
      let d = Number(candidate[i]);
      if (double && (d *= 2) > 9) d -= 9;
      sum += d;
    }
    if (sum % 10 === 0) return candidate;
  }
  throw new Error('unreachable');
}

// --- words and the key-name rule ---------------------------------------------

check('names are split into words at punctuation and camelCase, lower-cased, trailing digits dropped', () => {
  same(M.words('passwordConfirm'), ['password', 'confirm']);
  same(M.words('new_pin2'), ['new', 'pin']);
  same(M.words('password2Confirm'), ['password', 'confirm']);
  same(M.words('X-2FA-Code'), ['x', '2fa', 'code']);
  same(M.words('XMLHttpRequest'), ['xml', 'http', 'request']);
  same(M.words('user[password]'), ['user', 'password']);
  same(M.words('contraseña'), ['contraseña']);
});

check('the key-name rule masks by word, in every vocabulary', () => {
  const cases = {
    password: ['password', 'passwordConfirm', 'new_password', 'passwd', 'pwd', 'pw', 'passphrase', 'passcode', 'Passwort', 'kennwort', 'senha', 'contraseña', 'wachtwoord', 'salasana', 'losenord', 'mot_de_passe', 'user_pass'],
    'one-time-code': ['otp', 'totp', 'hotp', 'oneTimeCode', 'one_time_password', 'verification_code', 'verifyCode', 'mfaCode', '2faCode', 'tfa_code', 'smsCode', 'backupCode', 'recovery_code', 'recoveryKey'],
    card: ['cardNumber', 'card_number', 'cardnumber', 'cc-number', 'ccnum', 'creditCard', 'debit_card'],
    'card-security-code': ['cvv', 'cvv2', 'cvc', 'CVC2', 'csc', 'cvn', 'cav2', 'securityCode', 'card_code', 'cardVerificationValue'],
    pin: ['pin', 'PIN', 'pinCode', 'new_pin'],
    credential: ['securityAnswer', 'secret_answer', 'memorableWord', 'memorable_information', 'seedPhrase', 'mnemonic', 'privateKey'],
  };
  for (const [reason, names] of Object.entries(cases)) {
    for (const name of names) assert.equal(M.keyReason(name), reason, name);
  }
});

check('machine-issued names are not masked: token, secret, key, auth, code, state, csrf, session', () => {
  for (const name of ['token', 'access_token', 'refresh_token', 'id_token', 'secret', 'client_secret', 'key', 'apiKey', 'auth', 'code', 'state', 'csrf', '_csrf', 'session', 'email', 'username', 'q']) {
    assert.equal(M.keyReason(name), null, name);
  }
});

check('words are whole: footprint and pinned are not masked, boardingPass is (pass is a word)', () => {
  assert.equal(M.keyReason('footprint'), null);
  assert.equal(M.keyReason('pinned'), null);
  assert.equal(M.keyReason('passport'), null);
  assert.equal(M.keyReason('boardingPass'), 'password');
});

check('a name is read with its parent: card[number], user.password, a value inside password', () => {
  assert.equal(M.keyReason('number', 'card'), 'card');
  assert.equal(M.keyReason('number', 'cardDetails'), 'card');
  assert.equal(M.keyReason('number', 'order'), null);
  assert.equal(M.keyReason('password', 'user'), 'password');
  assert.equal(M.keyReason('current', 'password'), 'password');
  assert.equal(M.keyReason('answer', 'security'), 'credential');
});

check('pan is a card number only when its value is all digits', () => {
  assert.equal(M.keyReason('pan', '', '4111111111111111'), 'card');
  assert.equal(M.keyReason('pan', '', 'Peter'), null);
  assert.equal(M.keyReason('pan', '', '4111 1111'), null);
});

// --- the card rule -------------------------------------------------------------

check('the card rule takes each brand by prefix and length, with the Luhn check', () => {
  const valid = [
    luhnNumber('4', 13), luhnNumber('4', 16), luhnNumber('4', 19), // Visa
    luhnNumber('51', 16), luhnNumber('55', 16), luhnNumber('2221', 16), luhnNumber('2720', 16), // Mastercard
    luhnNumber('34', 15), luhnNumber('37', 15), // American Express
    luhnNumber('6011', 16), luhnNumber('644', 16), luhnNumber('649', 19), luhnNumber('65', 16), // Discover
    luhnNumber('3528', 16), luhnNumber('3589', 19), // JCB
    luhnNumber('30', 14), luhnNumber('36', 14), luhnNumber('38', 16), luhnNumber('39', 19), // Diners Club
    luhnNumber('62', 16), luhnNumber('62', 19), // UnionPay
    luhnNumber('5018', 12), luhnNumber('6759', 19), luhnNumber('6763', 16), // Maestro
    luhnNumber('508', 16), luhnNumber('81', 16), // RuPay
    luhnNumber('506099', 16), luhnNumber('650027', 18), // Verve
    luhnNumber('9792', 16), // Troy
    luhnNumber('2200', 16), luhnNumber('2204', 19), // Mir
    luhnNumber('1', 15), // UATP
    '4242424242424242', '5555555555554444', '2223003122003222', '378282246310005', '6011111111111117', '3566002020360505', '6200000000000005',
  ];
  for (const n of valid) assert.equal(M.isCardNumber(n), true, n);
  const invalid = [
    '4242424242424241', // Luhn
    luhnNumber('4', 15), // Visa has no 15-digit numbers
    luhnNumber('34', 16), // nor American Express 16
    luhnNumber('9111', 16), // no brand starts with 91
    luhnNumber('5018', 11), // too short for any card
    luhnNumber('4', 20), // too long
    luhnNumber('1', 16), // UATP is 15 digits
    '4242-4242-4242-424x',
  ];
  for (const n of invalid) assert.equal(M.isCardNumber(n), false, n);
});

check('card numbers may be written with spaces or dashes', () => {
  assert.equal(M.isCardNumber('4242 4242 4242 4242'), true);
  assert.equal(M.isCardNumber('4242-4242-4242-4242'), true);
  assert.equal(M.isCardNumber('3782 822463 10005'), true);
});

check('a card number is masked under any name, as a string or a number, except under identifier names', () => {
  assert.equal(masked('{"value":"4242424242424242"}'), '{"value":"[masked:card]"}');
  assert.equal(masked('{"value":4242424242424242}'), '{"value":"[masked:card]"}');
  assert.equal(masked('{"holder":"4242 4242 4242 4242"}'), '{"holder":"[masked:card]"}');
  for (const name of ['id', 'orderId', 'order_ref', 'invoice', 'trackingNumber', 'phone', 'tel', 'msisdn', 'imei', 'iccid', 'gtin', 'ean', 'upc', 'isbn', 'sku', 'ts', 'timestamp', 'ids']) {
    const text = `{"${name}":"4242424242424242","n":4242424242424242}`;
    assert.equal(masked(text).startsWith(`{"${name}":"4242424242424242"`), true, name);
  }
  // The identifier's name covers the values inside it too.
  assert.equal(masked('{"order":{"number":"4242424242424242"}}'), '{"order":{"number":"4242424242424242"}}');
});

check('in free text, only card numbers written in groups are masked, in text of at most 4 KB', () => {
  assert.equal(masked('{"note":"card 4242 4242 4242 4242 on file"}'), '{"note":"card [masked:card] on file"}');
  assert.equal(masked('{"note":"amex 3782-822463-10005."}'), '{"note":"amex [masked:card]."}');
  assert.equal(masked('{"note":"card 4242424242424242 on file"}'), '{"note":"card 4242424242424242 on file"}');
  assert.equal(masked('{"note":"4242 4242 4242 4241"}'), '{"note":"4242 4242 4242 4241"}');
  assert.equal(masked('{"note":"12 4242 4242 4242 4242"}'), '{"note":"12 [masked:card]"}');
  const long = `${'x'.repeat(4100)} 4242 4242 4242 4242`;
  assert.equal(masked(JSON.stringify({ note: long })), JSON.stringify({ note: long }));
});

check('a card number written in groups and followed by three digits, its security code, is masked without them', () => {
  assert.equal(masked('{"note":"card 4242 4242 4242 4242 737 thanks"}', 'application/json'), '{"note":"card [masked:card] 737 thanks"}');
  assert.equal(masked('{"note":"card 4242-4242-4242-4242-737"}', 'application/json'), '{"note":"card [masked:card]-737"}');
  assert.equal(masked('my card is 4242 4242 4242 4242 123 thanks', 'text/plain'), 'my card is [masked:card] 123 thanks');
  assert.equal(masked('my card is 4242-4242-4242-4242-123', 'text/plain'), 'my card is [masked:card]-123');
  const frame = M.maskFrame({ type: 'send', opcode: 1, data: '{"type":"message","text":"my card is 4242 4242 4242 4242 123"}' });
  same(plain(frame), { text: '{"type":"message","text":"my card is [masked:card] 123"}', changed: true, masked: [{ path: '$.text', reason: 'card' }] });
  // A 19-digit number in those groups is still masked whole, and three digits after 16 that are no card leave both.
  const visa19 = luhnNumber('4', 19);
  const grouped19 = `${visa19.slice(0, 4)} ${visa19.slice(4, 8)} ${visa19.slice(8, 12)} ${visa19.slice(12, 16)} ${visa19.slice(16)}`;
  assert.equal(masked(JSON.stringify({ note: `card ${grouped19}.` })), JSON.stringify({ note: 'card [masked:card].' }));
  assert.equal(masked('{"note":"4242 4242 4242 4241 737"}'), '{"note":"4242 4242 4242 4241 737"}');
});

// --- splicing ------------------------------------------------------------------

check('splicing leaves every byte it does not mask as it was: int64, 1.50, exponents, escapes, spacing', () => {
  const body =
    '{ "id": 12345678901234567890, "amount": 1.50, "rate": 1E3, "neg": -0.0,\n' +
    '  "user": {"email": "ada@example.com", "password": "hunter2", "name": "Ad\\u0061"},\n' +
    '  "remember": true, "none": null, "empty": "", "tags": ["a", "b"] }';
  const expected = body.replace('"hunter2"', `"${PW}"`);
  assert.equal(masked(body, 'application/json'), expected);
  const r = M.maskText(body, 'application/json');
  same(r.masked, [{ path: '$.user.password', reason: 'password' }]);
});

check('a body with nothing to mask comes out identical, and is reported unchanged', () => {
  for (const [text, type] of [
    ['{"a":1.50,"b":[12345678901234567890]}', 'application/json'],
    ['a=1&b=%20+x', 'application/x-www-form-urlencoded'],
    ['<a><b c="d">e</b></a>', 'application/xml'],
    ['hello world', 'text/plain'],
  ]) {
    const r = M.maskText(text, type);
    assert.equal(r.text, text);
    assert.equal(r.changed, false);
    same(r.masked, []);
  }
});

check('booleans, nulls and empty strings are never masked', () => {
  const body = '{"password":"","pin":null,"otp":true,"cvv":false}';
  assert.equal(masked(body), body);
});

check('numbers under a masked name become a JSON string', () => {
  assert.equal(masked('{"pin":1234,"cvc":123}'), '{"pin":"[masked:pin]","cvc":"[masked:card-security-code]"}');
});

check('a urlencoded body keeps %20 and + as they were and percent-encodes the marker', () => {
  const body = 'user=ada+lovelace&password=hunter%202&next=%2Fhome+page&q=a%20b&user%5Bpin%5D=1234';
  assert.equal(masked(body, 'application/x-www-form-urlencoded'), `user=ada+lovelace&password=${PW_URL}&next=%2Fhome+page&q=a%20b&user%5Bpin%5D=%5Bmasked%3Apin%5D`);
});

check('the same is true of fields named in brackets: user[password], card[number]', () => {
  const body = 'user[password]=a&card[number]=4&card[cvc]=1';
  assert.equal(masked(body, 'application/x-www-form-urlencoded'), `user[password]=${PW_URL}&card[number]=%5Bmasked%3Acard%5D&card[cvc]=%5Bmasked%3Acard-security-code%5D`);
});

check('a value that is already a marker is left as it is: masking twice changes nothing', () => {
  const once = masked('{"password":"x","note":"4242 4242 4242 4242"}');
  assert.equal(masked(once), once);
  const form = masked('password=x', 'application/x-www-form-urlencoded');
  assert.equal(masked(form, 'application/x-www-form-urlencoded'), form);
});

// --- formats -------------------------------------------------------------------

check('multipart: text fields by name and value, file parts left alone', () => {
  const b = '----nc';
  const body =
    `--${b}\r\nContent-Disposition: form-data; name="user"\r\n\r\nada\r\n` +
    `--${b}\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n` +
    `--${b}\r\nContent-Disposition: form-data; name="card"\r\n\r\n4242424242424242\r\n` +
    `--${b}\r\nContent-Disposition: form-data; name="pin"; filename="pin.txt"\r\nContent-Type: text/plain\r\n\r\n1234\r\n` +
    `--${b}--\r\n`;
  const out = masked(body, `multipart/form-data; boundary=${b}`);
  assert.equal(out, body.replace('\r\n\r\nhunter2\r\n', `\r\n\r\n${PW}\r\n`).replace('\r\n\r\n4242424242424242\r\n', '\r\n\r\n[masked:card]\r\n'));
});

check('XML: element text and attribute values, namespaces ignored', () => {
  const body = '<?xml version="1.0"?>\n<s:Envelope xmlns:s="urn:x"><s:Body><Login user="ada" password="hunter2"><m:Pin>1234</m:Pin><Note> hi </Note></Login></s:Body></s:Envelope>';
  const r = M.maskText(body, 'text/xml');
  assert.equal(r.text, body.replace('"hunter2"', `"${PW}"`).replace('>1234<', '>[masked:pin]<'));
  same(r.masked, [
    { path: '/Envelope/Body/Login/@password', reason: 'password' },
    { path: '/Envelope/Body/Login/Pin', reason: 'pin' },
  ]);
});

/** The values of an XML text as leavesOf() reads them, by path. */
const xmlValues = (text) => M.leavesOf(text, 'application/xml').leaves.map((l) => [l.path, l.value]);

check('XML: a value is read as a parser reads it: the five named references, and characters by decimal and hex number', () => {
  same(xmlValues('<a n="fish &amp; chips &lt;&gt; &quot;x&quot; &apos;y&apos;"><b>&#84;r0ub&#x34;dor&#X26;3 &#038; &#x00041;</b></a>'), [
    ['/a/@n', `fish & chips <> "x" 'y'`],
    ['/a/b', 'Tr0ub4dor&3 & A'],
  ]);
  // A card number written as references, masked whole by the card rule; the rest as it was.
  const body = '<checkout><ref>A-1 &amp; B</ref><pay>&#52;&#x32;42424242424242</pay><note>fish &amp; chips</note></checkout>';
  const r = M.maskText(body, 'application/xml');
  assert.equal(r.text, body.replace('&#52;&#x32;42424242424242', '[masked:card]'));
  same(r.masked, [{ path: '/checkout/pay', reason: 'card' }]);
  // A number may have any number of leading zeros, as XML allows.
  same(xmlValues('<a k="&#00000038;">&#x0000026; &#0000000000000065;</a>'), [
    ['/a/@k', '&'],
    ['/a', '& A'],
  ]);
  // What is no reference stays as it is written: a bare &, a number no character has, an unclosed one.
  same(xmlValues('<a>x & y &#0; &#000; &#xD800; &#x110000; &#00012345678; &amp</a>'), [['/a', 'x & y &#0; &#000; &#xD800; &#x110000; &#00012345678; &amp']]);
  const kept = '<a k="&#x26;&amp;">&lt;b&gt; &#160;</a>';
  assert.equal(M.maskText(kept, 'application/xml').text, kept);
});

check('XML: an element\'s text is all its character data, CDATA sections and the text around them, read as one value', () => {
  same(xmlValues('<a><![CDATA[x < y & z]]></a>'), [['/a', 'x < y & z']]);
  same(xmlValues('<a>Tr0ub<![CDATA[4dor&]]>3</a>'), [['/a', 'Tr0ub4dor&3']]);
  // As a serializer writes "]]>", which a CDATA section cannot hold: two sections.
  same(xmlValues('<a><![CDATA[x]]]]><![CDATA[>y]]></a>'), [['/a', 'x]]>y']]);
  // A comment or a processing instruction inside is not part of it; the spaces around it are trimmed.
  same(xmlValues('<a>\n  ab<!-- c -->cd<?pi x?>ef &amp; <![CDATA[ g ]]>\n</a>'), [['/a', 'abcdef &  g']]);
  // Child elements end it.
  same(xmlValues('<a>x<b>y</b>z</a>'), [['/a', 'x'], ['/a/b', 'y'], ['/a', 'z']]);
  // Masked by name, a value of several parts becomes one marker, a CDATA section alone keeps its markup.
  assert.equal(masked('<l><password>hunter<![CDATA[2&]]>x</password></l>', 'application/xml'), `<l><password>${PW}</password></l>`);
  assert.equal(masked('<l><password> <![CDATA[hunter2]]> </password></l>', 'application/xml'), `<l><password> <![CDATA[${PW}]]> </password></l>`);
  assert.equal(masked('<l><password><![CDATA[a]]><![CDATA[b]]></password><n>&amp;</n></l>', 'application/xml'), `<l><password>${PW}</password><n>&amp;</n></l>`);
  // White space trimmed from inside a CDATA section it begins or ends with is not part of the value: it stays, in its section.
  assert.equal(masked('<l><password><![CDATA[ hunter]]>2</password></l>', 'application/xml'), `<l><password><![CDATA[ ]]>${PW}</password></l>`);
  assert.equal(masked('<l><password>hunter<![CDATA[2\n ]]></password></l>', 'application/xml'), `<l><password>${PW}<![CDATA[\n ]]></password></l>`);
  assert.equal(masked('<n><![CDATA[  4242 4242 ]]>4242 4242</n>', 'application/xml'), '<n><![CDATA[  ]]>[masked:card]</n>');
});

check('XML: line ends read as a line feed, and in an attribute, tabs and line breaks as spaces, as a parser normalizes them', () => {
  same(xmlValues('<a v="x\ty\r\nz\nw">one\r\ntwo\rthree</a>'), [
    ['/a/@v', 'x y z w'],
    ['/a', 'one\ntwo\nthree'],
  ]);
  // A reference is not normalized: it says the character itself.
  same(xmlValues('<a v="x&#9;y&#10;z">a&#13;b</a>'), [
    ['/a/@v', 'x\ty\nz'],
    ['/a', 'a\rb'],
  ]);
});

check('XML: what a decoded value holds is replaced where it lies, written as its place writes text, so the document still reads', () => {
  // JSON in an attribute, its quotes written as references.
  const attribute = '<x data="{&quot;pin&quot;:&quot;1234&quot;,&quot;n&quot;:1.50}" other=\'{"pin":"9876"}\'/>';
  const a = M.maskText(attribute, 'application/xml');
  assert.equal(a.text, '<x data="{&quot;pin&quot;:&quot;[masked:pin]&quot;,&quot;n&quot;:1.50}" other=\'{"pin":"[masked:pin]"}\'/>');
  same(a.masked.map((m) => m.path), ['/x/@data>$.pin', '/x/@other>$.pin']);
  // Fields in element text, their & written as a reference.
  assert.equal(masked('<q>user=ada&amp;pin=1234&amp;x=1</q>', 'application/xml'), '<q>user=ada&amp;pin=%5Bmasked%3Apin%5D&amp;x=1</q>');
  // A card number written in groups in a note: around references, across a CDATA section, and into and out of one.
  const notes = [
    ['<n>card&#58; 4242 4242 4242 4242 &amp; more</n>', '<n>card&#58; [masked:card] &amp; more</n>'],
    ['<n>card 4242&#32;4242 <![CDATA[4242 4242]]> ok</n>', '<n>card [masked:card] ok</n>'],
    ['<n>card 4242 4242 <![CDATA[4242 4242 ok]]></n>', '<n>card [masked:card]<![CDATA[ ok]]></n>'],
    ['<n><![CDATA[card 4242 4242 ]]>4242 4242 ok</n>', '<n><![CDATA[card ]]>[masked:card] ok</n>'],
    ['<n><![CDATA[card 4242 4242 4242 4242 ok]]></n>', '<n><![CDATA[card [masked:card] ok]]></n>'],
    // From a CDATA section whose white space was trimmed, or into one: that white space stays, in its section.
    ['<n><![CDATA[  4242 4242 ]]>4242 4242 x</n>', '<n><![CDATA[  ]]>[masked:card] x</n>'],
    ['<n>x 4242 4242 <![CDATA[4242 4242  ]]></n>', '<n>x [masked:card]<![CDATA[  ]]></n>'],
  ];
  for (const [body, out] of notes) {
    assert.equal(masked(body, 'application/xml'), out, body);
    same(xmlValues(out), [['/n', M.leavesOf(body, 'application/xml').leaves[0].value.replace(/4242[ ]4242 4242 4242/, '[masked:card]')]], out);
  }
});

check('XML: a response that gives a typed value back with references has it masked too', () => {
  const echo = M.maskEntry(
    { request: { url: 'https://blog.example.com/api/echo', headers: [] }, response: { headers: [], content: { size: 40, mimeType: 'application/xml', text: '<r><p>Tr0ub4dor&amp;3</p><q>x &amp; y</q></r>' } } },
    { live: M.liveValues([{ value: 'Tr0ub4dor&3', reason: 'password' }]) },
  );
  assert.equal(echo.response.content.text, `<r><p>${PW}</p><q>x &amp; y</q></r>`);
});

check('GraphQL: variables, and string arguments written into the query', () => {
  const body = JSON.stringify({
    operationName: 'Login',
    query: 'mutation Login($pw: String!) { login(email: "ada@example.com", password: "hunter2", input: {pin: "1234", note: "x"}) { token } }',
    variables: { pw: 'hunter3', input: { cardNumber: '4242424242424242' } },
  });
  const r = M.maskText(body, 'application/json');
  assert.equal(
    r.text,
    body
      .replace('password: \\"hunter2\\"', `password: \\"${PW}\\"`)
      .replace('pin: \\"1234\\"', 'pin: \\"[masked:pin]\\"')
      .replace('"pw":"hunter3"', `"pw":"${PW}"`)
      .replace('"cardNumber":"4242424242424242"', '"cardNumber":"[masked:card]"'),
  );
  same(r.masked.map((m) => m.path), ['$.query>password', '$.query>pin', '$.variables.pw', '$.variables.input.cardNumber']);
  const doc = 'mutation { login(password: """hunter2""") { ok } }';
  assert.equal(masked(doc, 'application/graphql'), `mutation { login(password: "${PW}") { ok } }`);
});

check('GraphQL: a card number written in groups inside a string argument, in JSON and as application/graphql', () => {
  const doc = 'mutation { addNote(text: "card 4111 1111 1111 1111 on file", tag: """amex 3782-822463-10005""") { id } }';
  const out = 'mutation { addNote(text: "card [masked:card] on file", tag: """amex [masked:card]""") { id } }';
  const json = M.maskText(JSON.stringify({ query: doc }), 'application/json');
  assert.equal(json.text, JSON.stringify({ query: out }));
  same(json.masked, [
    { path: '$.query>text', reason: 'card' },
    { path: '$.query>tag', reason: 'card' },
  ]);
  const graphql = M.maskText(doc, 'application/graphql');
  assert.equal(graphql.text, out);
  same(graphql.masked, [
    { path: 'text', reason: 'card' },
    { path: 'tag', reason: 'card' },
  ]);
  // Through escapes, which move the number in the text.
  const escaped = 'mutation { addNote(text: "say \\"hi\\"\\u0021 4111 1111 1111 1111\\n") { id } }';
  assert.equal(masked(escaped, 'application/graphql'), 'mutation { addNote(text: "say \\"hi\\"\\u0021 [masked:card]\\n") { id } }');
  assert.equal(masked(JSON.stringify({ query: escaped })), JSON.stringify({ query: 'mutation { addNote(text: "say \\"hi\\"\\u0021 [masked:card]\\n") { id } }' }));
  // A string argument holds one level of JSON, as any string does.
  assert.equal(masked('mutation { save(data: "{\\"pin\\":\\"1234\\"}") { id } }', 'application/graphql'), 'mutation { save(data: "{\\"pin\\":\\"[masked:pin]\\"}") { id } }');
});

check('one level of JSON or form data inside a string is masked, and no deeper', () => {
  const nested = JSON.stringify({ payload: JSON.stringify({ password: 'hunter2', n: 1 }) }).replace('"n\\":1', '"n\\":12345678901234567890');
  assert.equal(masked(nested), nested.replace('\\"hunter2\\"', `\\"${PW}\\"`));
  assert.equal(masked('{"data":"user=ada&pin=1234"}'), '{"data":"user=ada&pin=%5Bmasked%3Apin%5D"}');
  const deeper = JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ password: 'x' }) }) });
  assert.equal(masked(deeper), deeper);
  const r = M.maskText(nested);
  same(r.masked, [{ path: '$.payload>$.password', reason: 'password' }]);
});

check('text that reads as no format gets the linear scans: key=value, "key": "value", grouped cards', () => {
  const text = 'login attempt\nuser=ada pw=hunter2 ok\n"pin": "1234", card 4242 4242 4242 4242\n';
  assert.equal(masked(text, 'text/plain'), `login attempt\nuser=ada pw=${PW_URL} ok\n"pin": "[masked:pin]", card [masked:card]\n`);
  // NDJSON is not one JSON value.
  assert.equal(masked('{"password":"a"}\n{"password":"b"}\n', 'application/x-ndjson'), `{"password":"${PW}"}\n{"password":"${PW}"}\n`);
});

check('a key=value pair that begins a line is read to its end, as a text/plain form writes each field', () => {
  // <form enctype="text/plain">: name=value\r\n per field, nothing encoded.
  for (const pw of ['correct horse battery', 'ab;cd', "p'ss", 'a"b<c>d', 'ab&cd', 'x&y z']) {
    const body = `username=ada\r\npassword=${pw}\r\n`;
    const r = M.maskText(body, 'text/plain');
    assert.equal(r.text, `username=ada\r\npassword=${PW_URL}\r\n`, pw);
    same(r.masked, [{ path: 'password', reason: 'password' }], pw);
    assert.equal(masked(r.text, 'text/plain'), r.text, `masking ${pw} twice changes nothing`);
  }
  // Indented, and the last line without its line break; '&' and another name= end the value, as in urlencoded text.
  assert.equal(masked('  pin=12 34\nnote=hi\npw=a b', 'text/plain'), `  pin=%5Bmasked%3Apin%5D\nnote=hi\npw=${PW_URL}`);
  assert.equal(masked('pin=1234&note=hello world', ''), 'pin=%5Bmasked%3Apin%5D&note=hello world');
  // A frame a page sends is such text too.
  same(plain(M.maskFrame({ type: 'send', opcode: 1, data: 'password=correct horse battery' })), { text: `password=${PW_URL}`, changed: true, masked: [{ path: 'password', reason: 'password' }] });
  // Over 1 MB as well.
  const big = `password=correct horse battery\r\nnote=${'x'.repeat(M.PARSE_LIMIT)}\r\n`;
  assert.equal(masked(big, 'text/plain'), big.replace('correct horse battery', PW_URL));
});

check('over 1 MB, nothing is parsed: the linear scans run, and a name known only from its parent is missed', () => {
  const pad = 'x'.repeat(M.PARSE_LIMIT);
  const small = '{"password":{"current":"hunter2"},"pin":"1234","pad":""}';
  assert.equal(masked(small), `{"password":{"current":"${PW}"},"pin":"[masked:pin]","pad":""}`);
  const big = small.replace('"pad":""', `"pad":"${pad}"`);
  const out = masked(big);
  assert.equal(out, big.replace('"pin":"1234"', '"pin":"[masked:pin]"'));
});

check('a binary body is left alone, except a multipart form, whose text fields are masked in its bytes', () => {
  const b = 'nc';
  const parts = [
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n`),
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="cover"; filename="c.png"\r\nContent-Type: image/png\r\n\r\n`),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 254, 128]),
    Buffer.from(`\r\n--${b}--\r\n`),
  ];
  const bytes = Buffer.concat(parts);
  const entry = {
    request: {
      method: 'POST',
      url: 'https://example.com/upload',
      headers: [{ name: 'Content-Length', value: String(bytes.length) }],
      bodySize: bytes.length,
      postData: { mimeType: `multipart/form-data; boundary=${b}`, text: bytes.toString('base64'), _encoding: 'base64' },
    },
  };
  M.maskEntry(entry);
  const out = Buffer.from(entry.request.postData.text, 'base64');
  const expected = Buffer.concat([Buffer.from(parts[0].toString('latin1').replace('hunter2', PW), 'latin1'), parts[1], parts[2], parts[3]]);
  assert.deepEqual(out, expected);
  assert.equal(entry.request.bodySize, expected.length);
  assert.equal(entry.request.headers[0].value, String(expected.length));

  const octets = { request: { url: 'https://example.com/x', headers: [], bodySize: 4, postData: { mimeType: 'application/octet-stream', text: btoa('pw=1'), _encoding: 'base64' } } };
  M.maskEntry(octets);
  assert.equal(octets.request.postData.text, btoa('pw=1'));
  assert.equal(octets._masked, undefined);
});

/** A request whose body Chrome handed over as bytes, not UTF-8: base64, marked postData._encoding. */
const bytesEntry = (mimeType, bytes) => ({
  request: { url: 'https://blog.example.com/x', headers: [{ name: 'Content-Length', value: String(bytes.length) }], bodySize: bytes.length, postData: { mimeType, text: bytes.toString('base64'), _encoding: 'base64' } },
});
const bytesOf = (entry) => Buffer.from(entry.request.postData.text, 'base64');

check('a body whose type says it is text but whose bytes are not UTF-8, as a legacy charset writes them, is masked byte by byte', () => {
  const cases = [
    ['text/xml; charset=ISO-8859-1', '<?xml version="1.0" encoding="ISO-8859-1"?><login><user>J\xfcrgen</user><password>gr\xfcn-geheim</password></login>', 'gr\xfcn-geheim', PW],
    ['application/soap+xml', '<s:Envelope><s:Body><Pin>1234</Pin><Name>Ren\xe9e</Name></s:Body></s:Envelope>', '1234', '[masked:pin]'],
    ['text/plain', 'user=J\xfcrgen\r\npassword=gr\xfcn geheim\r\n', 'gr\xfcn geheim', PW_URL],
    ['application/json; charset=windows-1252', '{"name":"\x80 Ren\xe9e","password":"gr\xfcn"}', '"gr\xfcn"', `"${PW}"`],
  ];
  for (const [type, latin1, secret, mark] of cases) {
    const bytes = Buffer.from(latin1, 'latin1');
    const entry = M.maskEntry(bytesEntry(type, bytes));
    const out = Buffer.from(latin1.replace(secret, mark), 'latin1');
    assert.deepEqual(bytesOf(entry), out, type);
    assert.equal(entry.request.postData._encoding, 'base64', type);
    same([entry.request.bodySize, entry.request.headers[0].value], [out.length, String(out.length)], type);
  }
  // Bytes no type calls text are left alone, as before.
  const png = bytesEntry('image/png', Buffer.from('\x89PNG password=x\xff', 'latin1'));
  assert.equal(M.maskEntry(png).request.postData.text, Buffer.from('\x89PNG password=x\xff', 'latin1').toString('base64'));
});

check('in such a body, a typed value is found as ISO-8859-1, windows-1252 or UTF-8 bytes, and masked where it is', () => {
  const live = M.liveValues([{ value: 'pässwörd', reason: 'password' }, { value: '€uro-pass', reason: 'password' }]);
  const json = M.maskEntry(bytesEntry('application/json', Buffer.from('{"k":"p\xe4ssw\xf6rd","e":"\x80uro-pass","n":"J\xfcrgen"}', 'latin1')), { live });
  assert.deepEqual(bytesOf(json), Buffer.from(`{"k":"${PW}","e":"${PW}","n":"J\xfcrgen"}`, 'latin1'));
  // A multipart form with a file, whose text field holds a typed value in UTF-8: masked in place, the file kept.
  const b = 'nc';
  const parts = [
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="k"\r\n\r\n`),
    Buffer.from('pässwörd'),
    Buffer.from(`\r\n--${b}\r\nContent-Disposition: form-data; name="f"; filename="f.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    Buffer.from([0, 255, 128, 1]),
    Buffer.from(`\r\n--${b}--\r\n`),
  ];
  const upload = M.maskEntry(bytesEntry(`multipart/form-data; boundary=${b}`, Buffer.concat(parts)), { live });
  assert.equal(upload.request.postData._masked, undefined);
  assert.deepEqual(bytesOf(upload), Buffer.concat([parts[0], Buffer.from(PW), parts[2], parts[3], parts[4]]));
  same(upload._masked, [{ at: 'body:k', reason: 'password' }, { at: 'header:content-length', reason: 'length' }]);
});

check('in such a body, a value is read in those charsets after its references and escapes are decoded, and as it is written', () => {
  // windows-1252 bytes beside a letter it has not, written as a reference or a \u escape.
  const live = M.liveValues([{ value: '\u20acuro\u043fpw', reason: 'password' }, { value: 'p\u00e4ss\u043fw', reason: 'password' }, { value: '\u20acuro\tpw12', reason: 'password' }]);
  const cases = [
    ['text/xml; charset=windows-1252', '<x><k>\x80uro&#1087;pw</k><n>Ren\xe9e</n></x>', '\x80uro&#1087;pw'],
    ['application/json; charset=windows-1252', '{"k":"\x80uro\\u043fpw","n":"Ren\xe9e"}', '\x80uro\\u043fpw'],
    // UTF-8 bytes, in a body that is not all UTF-8, on either side of a reference.
    ['application/xml', '<x><k>p\xc3\xa4ss&#x43f;w</k><n>Ren\xe9e</n></x>', 'p\xc3\xa4ss&#x43f;w'],
    // A tab in an attribute as it is written, beside a windows-1252 byte.
    ['application/xml', '<x k="\x80uro\tpw12"/>', '\x80uro\tpw12'],
  ];
  for (const [type, latin1, secret] of cases) {
    const entry = M.maskEntry(bytesEntry(type, Buffer.from(latin1, 'latin1')), { live });
    assert.deepEqual(bytesOf(entry), Buffer.from(latin1.replace(secret, PW), 'latin1'), `${type} ${latin1}`);
    same(entry._masked.map((m) => m.reason), ['password', 'length'], `${type} ${latin1}`);
  }
});

check('a binary body is left out whole when it holds a typed value as UTF-8, ISO-8859-1, windows-1252 or UTF-16 bytes', () => {
  const live = M.liveValues([{ value: 'pässwörd', reason: 'password' }, { value: '€uro-pass', reason: 'password' }]);
  for (const bytes of [Buffer.from('\0pässwörd\0'), Buffer.from('\0p\xe4ssw\xf6rd\0', 'latin1'), Buffer.from('\0\x80uro-pass\0', 'latin1'), Buffer.from('\0pässwörd\0', 'utf16le'), Buffer.from('\0€uro-pass\0', 'utf16le').swap16()]) {
    const entry = M.maskEntry(bytesEntry('application/octet-stream', bytes), { live });
    assert.equal(entry.request.postData._masked, 'whole', bytes.toString('hex'));
  }
  const miss = M.maskEntry(bytesEntry('application/octet-stream', Buffer.from('\0p\xe4ssw\xf6rt\0', 'latin1')), { live });
  assert.equal(miss.request.postData._masked, undefined);
});

check('multipart: a file part of a type of text, as a FormData sends a Blob of JSON, is masked as a body of its type', () => {
  const b = 'nc';
  const part = (name, type, content) => `--${b}\r\nContent-Disposition: form-data; name="${name}"; filename="blob"\r\nContent-Type: ${type}\r\n\r\n${content}\r\n`;
  const body =
    `--${b}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhi\r\n` +
    part('user', 'application/json', '{"email":"ada@example.com","password":"Hunter2Secret","n":12345678901234567890}') +
    part('soap', 'application/soap+xml; charset=utf-8', '<s:Envelope xmlns:s="urn:x"><s:Body><Pin>1234</Pin></s:Body></s:Envelope>') +
    part('form', 'application/x-www-form-urlencoded', 'user=ada&otp=834291') +
    part('cover', 'image/png', '{"password":"not read"}') +
    `--${b}--\r\n`;
  const r = M.maskText(body, `multipart/form-data; boundary=${b}`);
  assert.equal(
    r.text,
    body.replace('"Hunter2Secret"', `"${PW}"`).replace('<Pin>1234</Pin>', '<Pin>[masked:pin]</Pin>').replace('otp=834291', 'otp=%5Bmasked%3Aone-time-code%5D'),
  );
  same(r.masked, [
    { path: 'user>$.password', reason: 'password' },
    { path: 'soap>/Envelope/Body/Pin', reason: 'pin' },
    { path: 'form>otp', reason: 'one-time-code' },
  ]);
  // A typed value under a name that says nothing of it, in a body sent as text and in one sent as bytes, beside a binary file.
  const live = M.liveValues([{ value: 'Tr0ub4dor&3', reason: 'password' }]);
  const json = part('user', 'application/json', '{"k":"Tr0ub4dor&3"}');
  const text = { request: { url: 'https://blog.example.com/signup', headers: [], postData: { mimeType: `multipart/form-data; boundary=${b}`, text: `${json}--${b}--\r\n` } } };
  M.maskEntry(text, { live });
  same([text.request.postData.text, text._masked], [`${json.replace('"Tr0ub4dor&3"', `"${PW}"`)}--${b}--\r\n`, [{ at: 'body:user>$.k', reason: 'password' }]]);
  const png = Buffer.concat([Buffer.from(json), Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="f"; filename="f.png"\r\nContent-Type: image/png\r\n\r\n`), Buffer.from([0x89, 0x50, 0xff, 0]), Buffer.from(`\r\n--${b}--\r\n`)]);
  const binary = M.maskEntry(bytesEntry(`multipart/form-data; boundary=${b}`, png), { live });
  assert.equal(binary.request.postData._masked, undefined);
  assert.deepEqual(bytesOf(binary), Buffer.from(png.toString('latin1').replace('"Tr0ub4dor&3"', `"${PW}"`), 'latin1'));
});

check('multipart sent as text: a file part that is not text, and holds a typed value, leaves the body out whole, as a binary body does', () => {
  const b = 'nc';
  const live = M.liveValues([{ value: 'Tr0ub4dor&3', reason: 'password' }, { value: '\u20acuro-pass', reason: 'password' }]);
  const upload = (type, content) =>
    `--${b}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhi\r\n--${b}\r\nContent-Disposition: form-data; name="f"; filename="blob"\r\nContent-Type: ${type}\r\n\r\n${content}\r\n--${b}--\r\n`;
  const entry = (text) => ({ request: { url: 'https://blog.example.com/up', headers: [{ name: 'Content-Length', value: String(text.length) }], bodySize: text.length, postData: { mimeType: `multipart/form-data; boundary=${b}`, text } } });
  for (const content of ['secret: Tr0ub4dor&3', 'xTr0ub4dor&3x', 'T\0r\x000\0u\0b\x004\0d\0o\0r\0&\x003\0', '\u20acuro-pass']) {
    const e = M.maskEntry(entry(upload('application/octet-stream', content)), { live });
    same([e.request.postData.text, e.request.postData._masked, e._masked], ['', 'whole', [{ at: 'body', reason: 'password' }]], content);
    assert.equal(e.request.bodySize, upload('application/octet-stream', content).length, content);
  }
  // One that holds none is kept as it was, and a text field is read by the rules of text fields only.
  const kept = M.maskEntry(entry(upload('application/octet-stream', 'Tr0ub4dor-3')), { live });
  same([kept.request.postData.text, kept._masked ?? null], [upload('application/octet-stream', 'Tr0ub4dor-3'), null]);
  const note = upload('text/plain', 'x').replace('\r\n\r\nhi\r\n', '\r\n\r\nmy Tr0ub4dor&3\r\n');
  same([M.maskEntry(entry(note), { live }).request.postData.text], [note]);
});

// --- URLs ----------------------------------------------------------------------

check('maskUrl: the userinfo password and query fields, the rest of the URL as it was', () => {
  assert.equal(
    M.maskUrl('https://ada:hunter2@example.com:8443/login?user=ada&password=hunter2&next=%2Fa+b&q=a%20b#password=x'),
    `https://ada:${PW_URL}@example.com:8443/login?user=ada&password=${PW_URL}&next=%2Fa+b&q=a%20b#password=x`,
  );
  assert.equal(M.maskUrl('https://ada@example.com/?otp=123456'), 'https://ada@example.com/?otp=%5Bmasked%3Aone-time-code%5D');
  assert.equal(M.maskUrl('wss://example.com/socket?pin=1234'), 'wss://example.com/socket?pin=%5Bmasked%3Apin%5D');
});

check('maskUrl reads a path and query (:path), and leaves data:, blob: and about: URLs', () => {
  assert.equal(M.maskUrl('/welcome?user=ada&pw=hunter2'), `/welcome?user=ada&pw=${PW_URL}`);
  for (const url of ['data:text/plain,password=x?pw=1', 'about:blank?pw=1', 'blob:https://example.com/123?pw=1', 'javascript:void(0)']) {
    assert.equal(M.maskUrl(url), url);
  }
});

check('maskUrl leaves machine-issued tokens: token, code, state, access_token', () => {
  const url = 'https://example.com/cb?code=abc&state=xyz&access_token=t0k&token=t1k';
  assert.equal(M.maskUrl(url), url);
});

check('maskUrl masks card numbers by value, and GraphQL over GET: the query and its variables and extensions', () => {
  assert.equal(M.maskUrl('https://example.com/pay?cc=4242424242424242&ref=4242424242424242'), 'https://example.com/pay?cc=%5Bmasked%3Acard%5D&ref=4242424242424242');
  const query = encodeURIComponent('mutation{login(password:"hunter2")}');
  const variables = encodeURIComponent('{"pin":"1234","id":1}');
  const extensions = encodeURIComponent('{"otp":"999999"}');
  assert.equal(
    M.maskUrl(`https://example.com/graphql?query=${query}&variables=${variables}&extensions=${extensions}`),
    `https://example.com/graphql?query=${encodeURIComponent(`mutation{login(password:"${PW}")}`)}` +
      `&variables=${encodeURIComponent('{"pin":"[masked:pin]","id":1}')}&extensions=${encodeURIComponent('{"otp":"[masked:one-time-code]"}')}`,
  );
});

check('maskUrl is deterministic: one URL always masks to the same text', () => {
  const url = 'https://example.com/a?password=x&card=4242424242424242';
  assert.equal(M.maskUrl(url), M.maskUrl(url));
  assert.equal(M.maskUrl(M.maskUrl(url)), M.maskUrl(url));
});

// --- entries -------------------------------------------------------------------

/** A login POST as capture.js files it, with the password in every place a URL or a header can carry it. */
function loginEntry() {
  const body = 'csrf=c5rf-t0ken&user=ada&password=hunter%202&remember=on';
  const getUrl = 'https://blog.example.com/welcome?user=ada&password=hunter2';
  return {
    startedDateTime: '2026-10-16T10:00:00.000Z',
    request: {
      method: 'POST',
      url: 'https://ada:hunter2@blog.example.com/login?next=%2Fadmin&otp=123456',
      httpVersion: 'h2',
      headers: [
        { name: ':method', value: 'POST' },
        { name: ':path', value: '/login?next=%2Fadmin&otp=123456' },
        { name: 'content-type', value: 'application/x-www-form-urlencoded' },
        { name: 'content-length', value: String(body.length) },
        { name: 'referer', value: getUrl },
        { name: 'authorization', value: `Basic ${btoa('ada:hunter2')}` },
        { name: 'x-otp', value: '654321' },
        { name: 'x-acme-otp', value: '777777' },
        { name: 'x-card-number', value: '4242 4242 4242 4242' },
        { name: 'x-request-id', value: '4242424242424242' },
        { name: 'x-netcapture-secret', value: 'leaked' },
        { name: 'user-agent', value: 'Mozilla/5.0 pass' },
        { name: 'cookie', value: 'session=abc; password=hunter2' },
      ],
      queryString: [
        { name: 'next', value: '/admin' },
        { name: 'otp', value: '123456' },
      ],
      cookies: [{ name: 'session', value: 'abc' }],
      headersSize: 100,
      bodySize: body.length,
      postData: {
        mimeType: 'application/x-www-form-urlencoded',
        text: body,
        params: [
          { name: 'csrf', value: 'c5rf-t0ken' },
          { name: 'user', value: 'ada' },
          { name: 'password', value: 'hunter 2' },
          { name: 'remember', value: 'on' },
        ],
      },
    },
    response: {
      status: 302,
      headers: [
        { name: 'location', value: '/welcome?password=hunter2' },
        { name: 'x-otp', value: 'response headers are not masked by name' },
        { name: 'link', value: '</a?pin=1234>; rel=preload, </b>; rel=next' },
      ],
      redirectURL: '/welcome?password=hunter2',
      headersSize: 0,
      content: { size: 0, mimeType: 'text/html' },
    },
    _initiator: {
      type: 'script',
      url: getUrl,
      stack: { callFrames: [{ url: getUrl, lineNumber: 1 }], parent: { callFrames: [{ url: 'https://blog.example.com/app.js?pin=1234' }] } },
    },
    _target: { type: 'iframe', url: 'https://pay.example.com/frame?cvc=123' },
  };
}

check('maskEntry masks a request in every place: URL, query, headers, body, initiator, target, response URLs', () => {
  const entry = M.maskEntry(loginEntry());
  const req = entry.request;
  const header = (name) => req.headers.find((h) => h.name === name).value;
  assert.equal(req.url, `https://ada:${PW_URL}@blog.example.com/login?next=%2Fadmin&otp=%5Bmasked%3Aone-time-code%5D`);
  same(req.queryString, [
    { name: 'next', value: '/admin' },
    { name: 'otp', value: '[masked:one-time-code]' },
  ]);
  assert.equal(header(':path'), '/login?next=%2Fadmin&otp=%5Bmasked%3Aone-time-code%5D');
  assert.equal(header('referer'), `https://blog.example.com/welcome?user=ada&password=${PW_URL}`);
  assert.equal(header('authorization'), `Basic ${btoa(`ada:${PW}`)}`);
  assert.equal(header('x-otp'), '[masked:one-time-code]');
  assert.equal(header('x-acme-otp'), '[masked:one-time-code]');
  assert.equal(header('x-card-number'), '[masked:card]');
  assert.equal(header('x-request-id'), '4242424242424242');
  assert.equal(header('x-netcapture-secret'), '[redacted]');
  assert.equal(header('user-agent'), 'Mozilla/5.0 pass');
  assert.equal(header('cookie'), 'session=abc; password=hunter2', 'cookies are machine-issued and left to Redact cookies');
  const body = `csrf=c5rf-t0ken&user=ada&password=${PW_URL}&remember=on`;
  assert.equal(req.postData.text, body);
  same(req.postData.params, [
    { name: 'csrf', value: 'c5rf-t0ken' },
    { name: 'user', value: 'ada' },
    { name: 'password', value: PW },
    { name: 'remember', value: 'on' },
  ]);
  assert.equal(req.bodySize, body.length);
  assert.equal(header('content-length'), String(body.length));
  assert.equal(req.headersSize, req.headers.reduce((n, h) => n + h.name.length + h.value.length + 4, 0) + 2);
  const res = entry.response;
  assert.equal(res.headers[0].value, `/welcome?password=${PW_URL}`);
  assert.equal(res.headers[1].value, 'response headers are not masked by name');
  assert.equal(res.headers[2].value, '</a?pin=%5Bmasked%3Apin%5D>; rel=preload, </b>; rel=next');
  assert.equal(res.redirectURL, `/welcome?password=${PW_URL}`);
  assert.equal(entry._initiator.url, `https://blog.example.com/welcome?user=ada&password=${PW_URL}`);
  assert.equal(entry._initiator.stack.callFrames[0].url, entry._initiator.url);
  assert.equal(entry._initiator.stack.parent.callFrames[0].url, 'https://blog.example.com/app.js?pin=%5Bmasked%3Apin%5D');
  assert.equal(entry._target.url, 'https://pay.example.com/frame?cvc=%5Bmasked%3Acard-security-code%5D');
  same(entry._masked, [
    { at: 'url:userinfo', reason: 'password' },
    { at: 'url:otp', reason: 'one-time-code' },
    { at: 'header::path', reason: 'one-time-code' },
    { at: 'header:referer', reason: 'password' },
    { at: 'header:authorization', reason: 'password' },
    { at: 'header:x-otp', reason: 'one-time-code' },
    { at: 'header:x-acme-otp', reason: 'one-time-code' },
    { at: 'header:x-card-number', reason: 'card' },
    { at: 'body:password', reason: 'password' },
    { at: 'header:content-length', reason: 'length' },
    { at: 'response.header:location', reason: 'password' },
    { at: 'response.header:link', reason: 'pin' },
    { at: 'response.redirectURL', reason: 'password' },
    { at: 'initiator', reason: 'password' },
    { at: 'initiator', reason: 'pin' },
    { at: 'target', reason: 'card-security-code' },
  ]);
});

check('maskEntry is idempotent: a masked entry masks to itself, its _masked list unchanged', () => {
  const once = plain(M.maskEntry(loginEntry()));
  const twice = plain(M.maskEntry(structuredClone(once)));
  assert.deepEqual(twice, once);
});

check('Basic credentials: the user is kept, any password is masked; Bearer and others are left', () => {
  const header = (value) => {
    const entry = M.maskEntry({ request: { url: 'https://example.com/', headers: [{ name: 'Proxy-Authorization', value }] } });
    return entry.request.headers[0].value;
  };
  assert.equal(header(`Basic ${btoa('ada:pa:ss')}`), `Basic ${btoa(`ada:${PW}`)}`);
  assert.equal(header(`basic   ${btoa('hunter2')}`), `basic   ${btoa(PW)}`);
  assert.equal(header(`Basic ${btoa('ada:')}`), `Basic ${btoa('ada:')}`);
  assert.equal(header('Bearer eyJhbGciOi.x.y'), 'Bearer eyJhbGciOi.x.y');
  assert.equal(header('Basic not*base64'), 'Basic not*base64');
});

check('a masked body is measured in UTF-8 bytes for bodySize and Content-Length', () => {
  const text = '{"name":"Zoë","password":"pässwörd"}';
  const entry = M.maskEntry({
    request: { url: 'https://example.com/', headers: [{ name: 'Content-Length', value: '41' }], bodySize: 41, postData: { mimeType: 'application/json', text } },
  });
  const out = `{"name":"Zoë","password":"${PW}"}`;
  assert.equal(entry.request.postData.text, out);
  assert.equal(entry.request.bodySize, Buffer.byteLength(out));
  assert.equal(entry.request.headers[0].value, String(Buffer.byteLength(out)));
  same(entry._masked, [
    { at: 'body:$.password', reason: 'password' },
    { at: 'header:content-length', reason: 'length' },
  ]);
});

/** postData.params as capture.js builds them for a urlencoded Content-Type: the text split at '&' and '=', decoded. */
const formParams = (text) =>
  text
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=');
      const name = eq === -1 ? pair : pair.slice(0, eq);
      const value = eq === -1 ? '' : pair.slice(eq + 1);
      try {
        return { name: decodeURIComponent(name), value: decodeURIComponent(value) };
      } catch {
        return { name, value };
      }
    });

check('a JSON or XML body sent as urlencoded (jQuery\'s default) is masked in its params too, whose names hold the body', () => {
  const type = 'application/x-www-form-urlencoded; charset=UTF-8';
  const post = (text) => M.maskEntry({ request: { url: 'https://example.com/api/login', headers: [], postData: { mimeType: type, text, params: formParams(text) } } });
  const cases = [
    ['{"username":"ada","password":"hunter2-jq"}', '{"username":"ada","password":"[masked:password]"}', 'hunter2-jq'],
    ['{"note":"a&b","password":"hunter2-amp"}', '{"note":"a&b","password":"[masked:password]"}', 'hunter2-amp'],
    ['{"password":"abc=def"}', '{"password":"[masked:password]"}', 'abc'],
    ['<login><user>ada</user><password>hunter2-xml</password></login>', '<login><user>ada</user><password>[masked:password]</password></login>', 'hunter2-xml'],
  ];
  for (const [text, out, secret] of cases) {
    const entry = post(text);
    assert.equal(entry.request.postData.text, out, text);
    same(entry.request.postData.params, formParams(out), text);
    assert.equal(JSON.stringify(plain(entry)).includes(secret), false, `${secret} is still in ${JSON.stringify(entry.request.postData)}`);
  }
  // A pair the masking did not change is kept as it was recorded.
  const kept = { name: 'user', value: 'ada', comment: 'as recorded' };
  const entry = M.maskEntry({ request: { url: 'https://example.com/', headers: [], postData: { mimeType: type, text: 'user=ada&pin=1234', params: [kept, { name: 'pin', value: '1234' }] } } });
  same(entry.request.postData.params, [kept, { name: 'pin', value: '[masked:pin]' }]);
});

check('an entry with nothing to mask is left as it was, without _masked', () => {
  const entry = {
    request: { url: 'https://example.com/a?q=1', headers: [{ name: 'content-length', value: '7' }], queryString: [{ name: 'q', value: '1' }], bodySize: 7, postData: { mimeType: 'application/json', text: '{"a":1}' } },
    response: { headers: [{ name: 'location', value: '/b' }], redirectURL: '/b' },
  };
  const before = structuredClone(entry);
  M.maskEntry(entry);
  assert.deepEqual(plain(entry), before);
});

check('_masked lists at most 50 places', () => {
  const body = JSON.stringify(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`pw_${i}`, 'x'])));
  const entry = M.maskEntry({ request: { url: 'https://example.com/', headers: [], postData: { mimeType: 'application/json', text: body } } });
  assert.equal(entry._masked.length, M.MAX_MASKED);
  assert.equal(entry.request.postData.text.includes('"x"'), false, 'every value is masked, listed or not');
});

check('WebSocket frames: those the page sent are masked, frames received and binary frames are not', () => {
  const entry = M.maskEntry({
    request: { url: 'wss://example.com/socket?otp=123456', headers: [] },
    _webSocketMessages: [
      { type: 'send', time: 1, opcode: 1, data: '{"type":"auth","password":"hunter2","n":12345678901234567890}' },
      { type: 'receive', time: 2, opcode: 1, data: '{"password":"hunter2"}' },
      { type: 'send', time: 3, opcode: 2, data: btoa('password=hunter2') },
      { type: 'send', time: 4, opcode: 1, data: 'pin=1234' },
    ],
  });
  same(entry._webSocketMessages.map((m) => m.data), [
    `{"type":"auth","password":"${PW}","n":12345678901234567890}`,
    '{"password":"hunter2"}',
    btoa('password=hunter2'),
    'pin=%5Bmasked%3Apin%5D',
  ]);
  same(entry._masked, [
    { at: 'url:otp', reason: 'one-time-code' },
    { at: 'frame:0:$.password', reason: 'password' },
    { at: 'frame:3:pin', reason: 'pin' },
  ]);
  const frames = M.maskEntry({ request: { url: 'wss://example.com/', headers: [] }, _webSocketMessages: [{ type: 'send', data: 'pin=1' }] }, { frames: false });
  assert.equal(frames._webSocketMessages[0].data, 'pin=1');
});

// --- the live-value rule ---------------------------------------------------------
//
// The values of the fields a person typed a credential into, as the page
// agent reports them, are masked wherever a request sends them, whatever
// the name it sends them under.

const OTP = '834291';
const LIVE = M.liveValues([
  { value: 'Tr0ub4dor&3', reason: 'password' },
  { value: OTP, reason: 'one-time-code' },
  { value: 'my secret pw', reason: 'password' },
  { value: '4242', reason: 'card' },
  { value: 'pa"ss\\9', reason: 'password' },
  // Too short to be used, ever.
  { value: 'abc', reason: 'password' },
  // Not values: left out.
  { value: 42, reason: 'pin' },
  { value: '', reason: 'pin' },
  { value: 'no reason given', reason: 'Not A Reason!' },
]);
const OTP_MARK = '[masked:one-time-code]';
const live = (text, type = '') => M.maskText(text, type, LIVE).text;

check('liveValues keeps the values of 4 characters or more with a reason, and nothing else', () => {
  assert.equal(LIVE.size, 5);
  assert.equal(M.liveValues([]).size, 0);
  assert.equal(M.liveValues(null).size, 0);
});

check("a leaf equal to a masked field's value is masked whatever its key: JSON, form, multipart, XML, GraphQL, one level inside a string", () => {
  assert.equal(
    live(`{"code":"${OTP}","n":${OTP},"q":"Tr0ub4dor&3","other":"${OTP}0","short":"abc"}`),
    `{"code":"${OTP_MARK}","n":"${OTP_MARK}","q":"${PW}","other":"${OTP}0","short":"abc"}`,
  );
  assert.equal(live(`c=${OTP}&v=my+secret+pw&w=my%20secret%20pw&x=1`, 'application/x-www-form-urlencoded'), `c=${encodeURIComponent(OTP_MARK)}&v=${PW_URL}&w=${PW_URL}&x=1`);
  const boundary = 'b0und';
  const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="code"\r\n\r\n${OTP}\r\n--${boundary}--\r\n`;
  assert.equal(live(multipart, `multipart/form-data; boundary=${boundary}`), multipart.replace(OTP, OTP_MARK));
  assert.equal(live(`<v><c>${OTP}</c><d k="Tr0ub4dor&amp;3">x</d></v>`, 'application/xml'), `<v><c>${OTP_MARK}</c><d k="${PW}">x</d></v>`);
  const graphql = JSON.stringify({ query: `mutation { verify(code: "${OTP}") { ok } }` });
  assert.equal(M.maskText(graphql, 'application/json', LIVE).text.includes(OTP), false);
  assert.equal(live(JSON.stringify({ payload: JSON.stringify({ x: OTP }) })), JSON.stringify({ payload: JSON.stringify({ x: OTP_MARK }) }));
});

check('a value is found in its encoded forms too: URI-encoded, with + for spaces, JSON-escaped', () => {
  assert.equal(live('{"a":"my%20secret%20pw","b":"my+secret+pw","c":"Tr0ub4dor%263"}'), `{"a":"${PW}","b":"${PW}","c":"${PW}"}`);
  // 'pa"ss\9' JSON-escaped is pa\"ss\\9, sent here percent-encoded in a form.
  assert.equal(live('d=pa%5C%22ss%5C%5C9&e=1', 'application/x-www-form-urlencoded'), `d=${PW_URL}&e=1`);
});

// A value typed into a field cut inside an emoji, by its maxlength or by the
// page's script, holds half of it: a lone surrogate, which encodeURIComponent
// throws on. A browser never sends one: a form, URLSearchParams, fetch,
// XMLHttpRequest, TextEncoder and a URL write U+FFFD in its place, %EF%BF%BD
// percent-encoded; JSON.stringify writes a \u escape.
const LONE = ['hunter\ud83d2-pw', 'hunter\ude002-pw', 'hunter2-pw\ud83d'];
/** Too short to be looked for inside text: found only as the whole of a value. */
const SHORT_LONE = ['pin\ud83d', '\ude00pin', 'p\ud83dn1'];

check('a typed value with a lone surrogate (high, low, at the end) is taken, and masked as a form, JSON and a query send it', () => {
  const values = M.liveValues([...LONE, ...SHORT_LONE].map((value) => ({ value, reason: 'password' })));
  assert.equal(values.size, LONE.length + SHORT_LONE.length);
  for (const value of [...LONE, ...SHORT_LONE]) {
    const form = new URLSearchParams({ user: 'ada', k: value, x: '1' }).toString();
    assert.match(form, /%EF%BF%BD/);
    assert.equal(M.maskText(form, 'application/x-www-form-urlencoded', values).text, `user=ada&k=${PW_URL}&x=1`, form);
    for (const json of [JSON.stringify({ user: 'ada', k: value }), JSON.stringify({ user: 'ada', k: value.toWellFormed() })]) {
      assert.equal(M.maskText(json, 'application/json', values).text, `{"user":"ada","k":"${PW}"}`, json);
    }
    const url = new URL(`https://blog.example.com/login?k=${value}&next=%2F`).href;
    assert.equal(M.maskUrl(url, values), `https://blog.example.com/login?k=${PW_URL}&next=%2F`, url);
  }
  // JSON-escaped, as typed and as sent, inside a form.
  const quoted = M.liveValues([{ value: 'p"n\ud83d', reason: 'password' }]);
  for (const json of [JSON.stringify('p"n\ud83d'), JSON.stringify('p"n\ud83d'.toWellFormed())]) {
    const form = `${new URLSearchParams({ d: json.slice(1, -1) })}&e=1`;
    assert.equal(M.maskText(form, 'application/x-www-form-urlencoded', quoted).text, `d=${PW_URL}&e=1`, form);
  }
});

check('and so is it in XML, in text of no format and in a binary body: in UTF-8, and in UTF-16 as typed and as sent', () => {
  const values = M.liveValues([...LONE, ...SHORT_LONE].map((value) => ({ value, reason: 'password' })));
  for (const value of [...LONE, ...SHORT_LONE]) {
    const sent = value.toWellFormed();
    assert.equal(M.maskText(`<login><u>ada</u><k>${sent}</k></login>`, 'application/xml', values).text, `<login><u>ada</u><k>${PW}</k></login>`, sent);
    if (LONE.includes(value)) assert.equal(M.maskText(`my password is ${sent} now`, 'text/plain', values).text, `my password is ${PW} now`, sent);
    for (const bytes of [Buffer.from(new TextEncoder().encode(`\x00\x01${value}\xff`)), Buffer.from(`﻿${value}\x00`, 'utf16le'), Buffer.from(`﻿${sent}\x00`, 'utf16le')]) {
      const entry = M.maskEntry({ request: { url: 'https://blog.example.com/up', headers: [], bodySize: bytes.length, postData: { mimeType: 'application/octet-stream', _encoding: 'base64', text: bytes.toString('base64') } } }, { live: values });
      same(entry.request.postData, { mimeType: 'application/octet-stream', text: '', _masked: 'whole' }, bytes.toString('hex'));
    }
  }
});

check('and a text that holds it as sent is one the page agent looks at, and a key that holds it is not left in what a page stores', () => {
  for (const value of LONE) {
    const values = M.liveValues([{ value, reason: 'password' }]);
    const sent = value.toWellFormed();
    assert.equal(M.mayHoldLive(`saved ${sent} here`, values), true, sent);
    assert.equal(M.mayHoldLive(`saved ${sent.trim()}`, values), true, sent);
    const stored = JSON.stringify({ [sent]: 1 });
    same(M.maskStored(stored, values), { masked: 'password' }, stored);
  }
});

check('XML: a typed value is found whatever references or CDATA sections write it, in element text and in attributes', () => {
  const cases = [
    ['<k>Tr0ub4dor&amp;3</k>', `<k>${PW}</k>`],
    ['<k>Tr0ub4dor&#38;3</k>', `<k>${PW}</k>`],
    ['<k>Tr0ub4dor&#x26;3</k>', `<k>${PW}</k>`],
    ['<k>&#x54;r0ub4dor&#0038;3</k>', `<k>${PW}</k>`],
    ['<k>Tr0ub4dor&#00000038;3</k>', `<k>${PW}</k>`],
    ['<k>Tr0ub4dor&#x0000026;3</k>', `<k>${PW}</k>`],
    ['<k> <![CDATA[Tr0ub4dor&3]]> </k>', `<k> <![CDATA[${PW}]]> </k>`],
    ['<k>Tr0ub<![CDATA[4dor&]]>3</k>', `<k>${PW}</k>`],
    ['<k>Tr0ub4dor<![CDATA[&]]><!-- -->3</k>', `<k>${PW}</k>`],
    ['<k a="Tr0ub4dor&#38;3"/>', `<k a="${PW}"/>`],
    ["<k a='my secret\tpw'/>", `<k a='${PW}'/>`],
    ['<k a="pa&quot;ss\\9"/>', `<k a="${PW}"/>`],
  ];
  for (const [part, out] of cases) {
    const body = `<?xml version="1.0"?><login><u>ada &amp; co</u>${part}<n>&#160;</n></login>`;
    const r = M.maskText(body, 'application/xml', LIVE);
    assert.equal(r.text, body.replace(part, out), part);
    same(r.masked.map((m) => m.reason), ['password'], part);
  }
});

check('XML: a typed value is also found as it is written, as a page that writes XML without escaping it sends it', () => {
  const raw = M.liveValues([{ value: 'Tr0ub\t4dor3x', reason: 'password' }, { value: 'a&lt;b-cdef', reason: 'password' }, { value: 'p&#228;ss-w', reason: 'password' }]);
  // A tab in an attribute, which a parser reads as a space; references typed as they are, which it decodes.
  for (const [body, out, lives] of [
    ['<a k="Tr0ub\t4dor3x"/>', `<a k="${PW}"/>`, ['Tr0ub\t4dor3x']],
    ['<a><b>a&lt;b-cdef</b><c> p&#228;ss-w\n</c></a>', `<a><b>${PW}</b><c> ${PW}\n</c></a>`, ['a&lt;b-cdef', 'p&#228;ss-w']],
  ]) {
    const r = M.maskText(body, 'application/xml', raw);
    same([r.text, r.masked.map((m) => m.live)], [out, lives], body);
  }
  // In a response that gives it back too; what a parser reads it as stays a reading of its own.
  const echo = M.maskEntry(
    { request: { url: 'https://blog.example.com/api/echo', headers: [] }, response: { headers: [], content: { size: 40, mimeType: 'application/xml', text: '<r p="Tr0ub\t4dor3x" q="Tr0ub 4dor3x"/>' } } },
    { live: raw },
  );
  assert.equal(echo.response.content.text, `<r p="${PW}" q="Tr0ub 4dor3x"/>`);
});

check('XML: a reference to a name XML does not define, as HTML has, can stand for any one character of a typed value', () => {
  const html = M.liveValues([{ value: 'pässwörd', reason: 'password' }, { value: 'my secret pw', reason: 'password' }]);
  assert.equal(M.maskText('<k>p&auml;ssw&ouml;rd</k>', 'application/xml', html).text, `<k>${PW}</k>`);
  assert.equal(M.maskText('<p v="my&nbsp;secret&nbsp;pw">x</p>', 'text/html', html).text, `<p v="${PW}">x</p>`);
  // Only where the rest of the value is the typed value's, and a reference stands for one character, never none or two.
  for (const body of ['<k>p&auml;ssw&ouml;rds</k>', '<k>p&auml;&auml;ssw&ouml;rd</k>', '<k>p&auml;sswrd</k>', '<k>&auml;&auml;&auml;&auml;</k>']) {
    assert.equal(M.maskText(body, 'application/xml', html).text, body, body);
  }
  // And only where the rest says enough of it: at least 4 characters, and at least half of the value's.
  const short = M.liveValues([{ value: '1234', reason: 'pin' }, { value: '834291', reason: 'one-time-code' }, { value: 'p\u00e4\u00df-w\u00f6r', reason: 'password' }]);
  for (const body of ['<p>&nbsp;&nbsp;&nbsp;&nbsp;</p>', '<p>1&nbsp;&nbsp;4</p>', '<p>83&x;&y;&z;1</p>', '<p>p&auml;&szlig;-w&ouml;&eacute;</p>']) {
    const r = M.maskText(body, 'text/html', short);
    same([r.text, r.masked], [body, []], body);
  }
  assert.equal(M.maskText('<p>83&x;&y;91</p>', 'text/html', short).text, '<p>[masked:one-time-code]</p>');
  const page = { request: { url: 'https://blog.example.com/p', headers: [] }, response: { headers: [], content: { size: 32, mimeType: 'application/xhtml+xml', text: '<p>&nbsp;&nbsp;&nbsp;&nbsp;</p>' } } };
  same([M.maskEntry(page, { live: short }).response.content, page._masked ?? null], [{ size: 32, mimeType: 'application/xhtml+xml', text: '<p>&nbsp;&nbsp;&nbsp;&nbsp;</p>' }, null]);
  // Read as written otherwise, and found in bounded time however many there are.
  same(xmlValues('<k>&eacute;t&eacute;</k>'), [['/k', '&eacute;t&eacute;']]);
  const many = `<k>${'&x;'.repeat(20_000)}</k>`;
  const at = Date.now();
  assert.equal(M.maskText(many, 'application/xml', html).text, many);
  assert.ok(Date.now() - at < 1000, `${Date.now() - at} ms`);
});

check('JSON: values and names are read through their escapes, \\u ones included, as in a GraphQL string argument', () => {
  assert.equal(live('{"k":"Tr0ub4dor\\u00263","m":"my\\u0020secret\\u0020pw","n":"\\u0070a\\"ss\\\\9"}'), `{"k":"${PW}","m":"${PW}","n":"${PW}"}`);
  assert.equal(masked('{"p\\u0061ssword":"x","note":"\\u0034242 4242 4242 4242"}'), `{"p\\u0061ssword":"${PW}","note":"[masked:card]"}`);
  assert.equal(M.maskText('mutation { login(k: "Tr0ub4dor\\u00263") { ok } }', 'application/graphql', LIVE).text, `mutation { login(k: "${PW}") { ok } }`);
});

/** A form's values as a page in a legacy charset writes the characters its charset has not: numeric character references. */
const references = (s) => s.replace(/[^\x00-\x7f]/g, (c) => `&#${c.codePointAt(0)};`);
const LEGACY = M.liveValues([
  { value: 'pässwörd', reason: 'password' },
  { value: '€uro-pass', reason: 'password' },
  { value: 'пароль-1', reason: 'password' },
]);

check('a form value is also read as a legacy charset sends it: ISO-8859-1 and windows-1252 bytes, escape(), character references', () => {
  const cyrillic = encodeURIComponent(references('пароль-1'));
  const body = `user=J%FCrgen&a=p%E4ssw%F6rd&b=%80uro-pass&c=${cyrillic}&d=%u043F%u0430%u0440%u043E%u043B%u044C-1&e=p%e4ssw%f6rd&f=p%C3%A4ssw%C3%B6rd&g=p%E4ssw%F6rdX`;
  const r = M.maskText(body, 'application/x-www-form-urlencoded', LEGACY);
  assert.equal(r.text, `user=J%FCrgen&a=${PW_URL}&b=${PW_URL}&c=${PW_URL}&d=${PW_URL}&e=${PW_URL}&f=${PW_URL}&g=p%E4ssw%F6rdX`);
  same(r.masked.map((m) => m.path), ['a', 'b', 'c', 'd', 'e', 'f']);
  // Bytes a legacy charset writes that are UTF-8 as well: Ö² (U+05B2 in UTF-8) and ß€ (U+07C0).
  const valid = M.liveValues([{ value: '\u00d6\u00b2xyz123', reason: 'password' }, { value: '\u00df\u20acxyz12', reason: 'password' }]);
  assert.equal(M.maskText('user=ada&k=%D6%B2xyz123&j=%DF%80xyz12', 'application/x-www-form-urlencoded', valid).text, `user=ada&k=${PW_URL}&j=${PW_URL}`);
  assert.equal(M.maskUrl('https://blog.example.com/login?k=%D6%B2xyz123', valid), `https://blog.example.com/login?k=${PW_URL}`);
  // A query string, and a field one level down a string.
  assert.equal(M.maskUrl('https://blog.example.com/login?a=p%E4ssw%F6rd&next=%2F', LEGACY), `https://blog.example.com/login?a=${PW_URL}&next=%2F`);
  assert.equal(M.maskText('{"data":"x=1&a=p%E4ssw%F6rd"}', 'application/json', LEGACY).text, `{"data":"x=1&a=${PW_URL}"}`);
  // A multipart text field, and a text/plain form, which write the references as they are.
  const boundary = 'b0und';
  const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="k"\r\n\r\n${references('пароль-1')}\r\n--${boundary}\r\nContent-Disposition: form-data; name="n"\r\n\r\nfish &#38; chips\r\n--${boundary}--\r\n`;
  assert.equal(M.maskText(multipart, `multipart/form-data; boundary=${boundary}`, LEGACY).text, multipart.replace(references('пароль-1'), PW));
  assert.equal(M.maskText(`user=ada\r\nk=${references('пароль-1')}\r\n`, 'text/plain', LEGACY).text, `user=ada\r\nk=${PW_URL}\r\n`);
  // A reference's number may have leading zeros there too.
  assert.equal(M.maskText(`user=ada\r\nk=${references('пароль-1').replaceAll('&#', '&#0000000')}\r\n`, 'text/plain', LEGACY).text, `user=ada\r\nk=${PW_URL}\r\n`);
  // Without the values, nothing is read otherwise.
  assert.equal(M.maskText(body, 'application/x-www-form-urlencoded').text, body);
  // Every character windows-1252 gives the bytes 0x80 to 0x9F, as TextDecoder reads them.
  const decoder = new TextDecoder('windows-1252');
  for (let byte = 0x80; byte <= 0x9f; byte++) {
    const ch = decoder.decode(new Uint8Array([byte]));
    if (ch.charCodeAt(0) === byte) continue; // unassigned: the byte's own control character, read as ISO-8859-1
    const sent = `k=x%${byte.toString(16).toUpperCase()}-pass`;
    assert.equal(M.maskText(sent, 'application/x-www-form-urlencoded', M.liveValues([{ value: `x${ch}-pass`, reason: 'password' }])).text, `k=${PW_URL}`, ch);
  }
});

check('in parsed text a leaf is compared whole, trimmed: a value inside a longer leaf is not masked', () => {
  assert.equal(live(`{"note":"the code ${OTP} was sent"}`), `{"note":"the code ${OTP} was sent"}`);
  assert.equal(live(`{"code":" ${OTP} "}`), `{"code":"${OTP_MARK}"}`);
});

check('in text that reads as no format, a value of 6 characters or more is replaced inside it, at non-alphanumeric boundaries only', () => {
  assert.equal(live(`my code is ${OTP}. thanks`, 'text/plain'), `my code is ${OTP_MARK}. thanks`);
  assert.equal(live(`x${OTP} and ${OTP}9 and _${OTP}_`, 'text/plain'), `x${OTP} and ${OTP}9 and _${OTP_MARK}_`);
  assert.equal(live('a pin of 4242 here', 'text/plain'), 'a pin of 4242 here');
  assert.equal(live('said Tr0ub4dor&3, twice: Tr0ub4dor&3', 'text/plain'), `said ${PW}, twice: ${PW}`);
});

check('in text that reads as no format, a value is found as JSON, XML and a URL escape it too', () => {
  // NDJSON is not one JSON value, and an array's values are not "name": "value" pairs.
  assert.equal(live('{"a":1}\n["pa\\"ss\\\\9", 1]\n', 'application/x-ndjson'), `{"a":1}\n["${PW}", 1]\n`);
  assert.equal(live('sent my%20secret%20pw and my+secret+pw, then Tr0ub4dor%263.', 'text/plain'), `sent ${PW} and ${PW}, then ${PW}.`);
  // Over 1 MB an XML body is not parsed: its escapes are looked for, in text and in attributes.
  const big = `<r><pad>${'x'.repeat(M.PARSE_LIMIT)}</pad><k>Tr0ub4dor&amp;3</k><a v="pa&quot;ss\\9"/><b v='pa"ss\\9'/><d>Tr0ub4dor&#38;3</d><h>Tr0ub4dor&#x26;3</h></r>`;
  const out = M.maskText(big, 'application/xml', LIVE);
  assert.equal(
    out.text,
    big.replace('Tr0ub4dor&amp;3', PW).replace('pa&quot;ss\\9', PW).replace(`'pa"ss\\9'`, `'${PW}'`).replace('Tr0ub4dor&#38;3', PW).replace('Tr0ub4dor&#x26;3', PW),
  );
  same(out.masked.map((m) => m.live), ['Tr0ub4dor&3', 'pa"ss\\9', 'pa"ss\\9', 'Tr0ub4dor&3', 'Tr0ub4dor&3']);
  // At the same boundaries as the value itself.
  assert.equal(live('xTr0ub4dor&amp;3 and my%20secret%20pwd', 'text/plain'), 'xTr0ub4dor&amp;3 and my%20secret%20pwd');
});

check('XML that is not parsed, over 1 MB or not well-formed, is read as a parser reads it for typed values: references, CDATA sections', () => {
  const typed = `Tr0ub&<"'>]]>xpw1`;
  const values = M.liveValues([{ value: typed, reason: 'password' }, { value: 'Tr0ub4dor&3', reason: 'password' }, { value: 'p\u00e4ssw\u00f6rd', reason: 'password' }]);
  const pad = `<pad>${'x'.repeat(M.PARSE_LIMIT)}</pad>`;
  const cases = [
    // As XMLSerializer writes an attribute: & < > " escaped, ' as it is.
    [`<v k="Tr0ub&amp;&lt;&quot;'&gt;]]&gt;xpw1"/>`, `<v k="${PW}"/>`],
    ['<d>Tr0ub&#38;&#60;&#34;&#39;&#62;]]&#62;xpw1</d>', `<d>${PW}</d>`],
    ['<h>Tr0ub&#x26;&#x3c;&#x22;&#x27;&#x3e;]]&#x3e;xpw1</h>', `<h>${PW}</h>`],
    [`<c><![CDATA[Tr0ub&<"'>]]]]><![CDATA[>xpw1]]></c>`, `<c>${PW}</c>`],
    ['<k>Tr0ub4dor&#38;3</k><k>Tr0ub4dor&#x0026;3</k>', `<k>${PW}</k><k>${PW}</k>`],
    ['<k>Tr0ub<![CDATA[4dor&]]>3</k>', `<k>${PW}</k>`],
    ['<k>p&#228;ssw&#xF6;rd</k>', `<k>${PW}</k>`],
    // Into a CDATA section and out of one, which stays closed and opened around the marker.
    ['<s><![CDATA[x Tr0u]]>b4dor&amp;3</s>', `<s><![CDATA[x ]]>${PW}</s>`],
    ['<s>Tr0ub4dor<![CDATA[&3 y]]></s>', `<s>${PW}<![CDATA[ y]]></s>`],
  ];
  for (const [part, out] of cases) {
    for (const body of [`<r>${pad}${part}<n>fish &amp; chips</n></r>`, `<div class=x>${part}<input disabled><n>fish &amp; chips</n></div>`]) {
      const r = M.maskText(body, body.startsWith('<div') ? 'text/html' : 'application/xml', values);
      assert.equal(r.text, body.replace(part, out), `${part}${body.startsWith('<div') ? ' in HTML' : ''}`);
      assert.ok(r.masked.length === (out.match(/masked/g) ?? []).length && r.masked.every((m) => m.reason === 'password' && m.path === ''), part);
    }
  }
  // At the same boundaries as in the text itself, and nothing where the decoded text holds none.
  const kept = `<r>${pad}<k>xTr0ub4dor&#38;3</k><k>Tr0ub4dor&#38;3x</k><k>Tr0ub&#38;4dor3</k><k>&eacute;Tr0ub4dor&amp;3</k></r>`;
  assert.equal(M.maskText(kept, 'application/xml', values).text, kept.replace('&eacute;Tr0ub4dor&amp;3', `&eacute;${PW}`));
  // In a body read byte by byte, also with its bytes read as windows-1252.
  const legacy = M.liveValues([{ value: '\u20acuro\u043fpw', reason: 'password' }]);
  const bytes = Buffer.from(`<r>${pad}<k>\x80uro&#1087;pw</k></r>`, 'latin1');
  const entry = M.maskEntry(bytesEntry('text/xml; charset=windows-1252', bytes), { live: legacy });
  assert.deepEqual(bytesOf(entry), Buffer.from(`<r>${pad}<k>${PW}</k></r>`, 'latin1'));
});

check('over 1 MB, the live-value pass runs on the text as it does on text of no format', () => {
  const big = `{"pad":"${'x'.repeat(M.PARSE_LIMIT)}","k":"${OTP}"}`;
  const out = M.maskText(big, 'application/json', LIVE).text;
  assert.equal(out.includes(OTP), false);
  assert.equal(out.length, big.length - OTP.length + OTP_MARK.length);
});

check('splicing still leaves every other byte as it was', () => {
  const body = `{"n":12345678901234567890,"amount":1.50,"e":1e+3,"s":"a\\u00e9","c":"${OTP}"}`;
  assert.equal(live(body), body.replace(`"${OTP}"`, `"${OTP_MARK}"`));
});

check('without live values, and with something that is not them, masking is as before', () => {
  const body = `{"code":"${OTP}"}`;
  assert.equal(M.maskText(body, 'application/json').text, body);
  assert.equal(M.maskText(body, 'application/json', 3).text, body);
  assert.equal(M.maskUrl(`https://blog.example.com/verify?c=${OTP}`, 0), `https://blog.example.com/verify?c=${OTP}`);
});

check('URLs: a query value equal to a live value is masked; the path is not', () => {
  const url = `https://blog.example.com/verify/${OTP}?c=${OTP}&next=%2Fhome`;
  assert.equal(M.maskUrl(url, LIVE), `https://blog.example.com/verify/${OTP}?c=${encodeURIComponent(OTP_MARK)}&next=%2Fhome`);
  assert.equal(M.maskUrl(url), url);
});

check('request headers: a value equal to a live value is masked, whatever its name; response headers only as URLs', () => {
  const entry = M.maskEntry(
    {
      request: {
        url: 'https://blog.example.com/api/verify',
        headers: [
          { name: 'x-verify', value: OTP },
          { name: 'authorization', value: 'Tr0ub4dor&3' },
          { name: 'x-trace', value: `${OTP}-1` },
          { name: 'referer', value: `https://blog.example.com/otp?c=${OTP}` },
        ],
      },
      response: {
        headers: [
          { name: 'x-echo', value: OTP },
          { name: 'location', value: `/otp/?c=${OTP}` },
        ],
      },
    },
    { live: LIVE },
  );
  same(entry.request.headers.map((h) => h.value), [OTP_MARK, PW, `${OTP}-1`, `https://blog.example.com/otp?c=${encodeURIComponent(OTP_MARK)}`]);
  same(entry.response.headers.map((h) => h.value), [OTP, `/otp/?c=${encodeURIComponent(OTP_MARK)}`]);
  same(entry._masked, [
    { at: 'header:x-verify', reason: 'one-time-code' },
    { at: 'header:authorization', reason: 'password' },
    { at: 'header:referer', reason: 'one-time-code' },
    { at: 'response.header:location', reason: 'one-time-code' },
  ]);
});

check('a redirect that keeps the query keeps a live value masked: Location, Content-Location, Link and redirectURL', () => {
  const hits = [];
  const entry = M.maskEntry(
    {
      request: { url: `https://blog.example.com/verify?c=${OTP}`, headers: [] },
      response: {
        status: 301,
        headers: [
          { name: 'Location', value: `https://blog.example.com/verify/?c=${OTP}` },
          { name: 'Content-Location', value: `/verify?c=${OTP}&x=1` },
          { name: 'Link', value: `</verify/?c=${OTP}>; rel=canonical` },
        ],
        redirectURL: `https://blog.example.com/verify/?c=${OTP}`,
      },
    },
    { live: LIVE, onLive: (value, at) => hits.push([value, at]) },
  );
  const mark = encodeURIComponent(OTP_MARK);
  assert.equal(entry.request.url, `https://blog.example.com/verify?c=${mark}`);
  same(entry.response.headers.map((h) => h.value), [`https://blog.example.com/verify/?c=${mark}`, `/verify?c=${mark}&x=1`, `</verify/?c=${mark}>; rel=canonical`]);
  assert.equal(entry.response.redirectURL, `https://blog.example.com/verify/?c=${mark}`);
  same(entry._masked.map((m) => m.at), ['url:c', 'response.header:location', 'response.header:content-location', 'response.header:link', 'response.redirectURL']);
  same(hits.map(([, at]) => at), ['url:c', 'response.header:location', 'response.header:content-location', 'response.header:link', 'response.redirectURL']);
  const without = M.maskEntry({ request: { url: 'https://blog.example.com/verify', headers: [] }, response: { headers: [{ name: 'location', value: `/verify/?c=${OTP}` }], redirectURL: `/verify/?c=${OTP}` } });
  same([without.response.headers[0].value, without.response.redirectURL], [`/verify/?c=${OTP}`, `/verify/?c=${OTP}`]);
});

check('a response body that gives a live value back whole has that value masked: JSON, urlencoded, XML; nothing else of it', () => {
  const respond = (text, mimeType, more = {}) =>
    M.maskEntry(
      { request: { url: 'https://blog.example.com/api/echo', headers: [] }, response: { headers: [{ name: 'Content-Length', value: String(text.length) }], bodySize: text.length, content: { size: text.length, mimeType, text, ...more } } },
      { live: LIVE },
    );
  const echo = `{"method":"POST","received":{"p":"Tr0ub4dor&3","n":${OTP},"note":"the code ${OTP} was sent","short":"abc"}}`;
  const json = respond(echo, 'application/json');
  const out = `{"method":"POST","received":{"p":"${PW}","n":"${OTP_MARK}","note":"the code ${OTP} was sent","short":"abc"}}`;
  assert.equal(json.response.content.text, out);
  same(json._masked, [
    { at: 'response.body:$.received.p', reason: 'password' },
    { at: 'response.body:$.received.n', reason: 'one-time-code' },
    { at: 'response.header:content-length', reason: 'length' },
  ]);
  same([json.response.content.size, json.response.bodySize, json.response.headers[0].value], [out.length, out.length, String(out.length)]);
  assert.equal(respond(`c=${OTP}&d=1`, 'application/x-www-form-urlencoded').response.content.text, `c=${encodeURIComponent(OTP_MARK)}&d=1`);
  assert.equal(respond(`<r><c>${OTP}</c></r>`, 'application/xml').response.content.text, `<r><c>${OTP_MARK}</c></r>`);
  assert.equal(respond(`{"c":"${OTP}"}`, 'text/plain').response.content.text, `{"c":"${OTP_MARK}"}`);
  // A page that shows it back, text that reads as no format, and a binary body keep it.
  for (const [text, type, more] of [
    [`<p>Your code: <b>${OTP}</b></p>`, 'text/html'],
    [`{"c":"${OTP}"}`, 'text/html'],
    [`code ${OTP}`, 'text/plain'],
    [btoa(`{"c":"${OTP}"}`), 'application/json', { encoding: 'base64' }],
  ]) {
    const entry = respond(text, type, more);
    assert.equal(entry.response.content.text, text, type);
    assert.equal(entry._masked, undefined, type);
  }
  // A compressed body keeps the sizes that were not its length.
  const gzipped = M.maskEntry(
    { request: { url: 'https://blog.example.com/api/echo', headers: [] }, response: { headers: [{ name: 'content-length', value: '20' }], bodySize: 20, content: { size: 13, mimeType: 'application/json', text: `{"c":"${OTP}"}` } } },
    { live: LIVE },
  );
  same([gzipped.response.content.size, gzipped.response.bodySize, gzipped.response.headers[0].value], [13 - OTP.length - 2 + OTP_MARK.length + 2, 20, '20']);
  const without = M.maskEntry({ request: { url: 'https://blog.example.com/api/echo', headers: [] }, response: { headers: [], content: { size: 13, mimeType: 'application/json', text: `{"c":"${OTP}"}` } } });
  assert.equal(without.response.content.text, `{"c":"${OTP}"}`);
  assert.equal(M.maskEntry(structuredClone(plain(json)), { live: LIVE }).response.content.text, out, 'masking twice changes nothing');
});

check('maskEntry says which live value masked what, and where', () => {
  const hits = [];
  M.maskEntry(
    {
      request: {
        url: `https://blog.example.com/done?c=${OTP}`,
        headers: [{ name: 'x-verify', value: 'my secret pw' }],
        postData: { mimeType: 'application/json', text: `{"p":"Tr0ub4dor&3","password":"Tr0ub4dor&3"}` },
      },
      _webSocketMessages: [{ type: 'send', opcode: 1, data: `{"k":"${OTP}"}` }],
    },
    { live: LIVE, onLive: (value, at) => hits.push([value, at]) },
  );
  same(hits, [
    [OTP, 'url:c'],
    ['my secret pw', 'header:x-verify'],
    ['Tr0ub4dor&3', 'body:$.p'],
    [OTP, 'frame:0:$.k'],
  ]);
});

check('a binary body that holds a live value is left out whole, as _masked whole; one that does not is kept', () => {
  const binary = (bytes) => ({ request: { url: 'https://blog.example.com/up', headers: [], bodySize: bytes.length, postData: { mimeType: 'application/octet-stream', _encoding: 'base64', text: btoa(bytes) } } });
  const hit = M.maskEntry(binary(`\x00\x01${OTP}\xff\xfe`), { live: LIVE });
  same(hit.request.postData, { mimeType: 'application/octet-stream', text: '', _masked: 'whole' });
  same(hit._masked, [{ at: 'body', reason: 'one-time-code' }]);
  const miss = M.maskEntry(binary('\x00\x01\x02\xff'), { live: LIVE });
  assert.equal(miss.request.postData.text, btoa('\x00\x01\x02\xff'));
  assert.equal('_masked' in miss, false);
  // A value is looked for in the bytes it is sent as: UTF-8.
  const utf8 = M.liveValues([{ value: 'pässwörd', reason: 'password' }]);
  const accented = M.maskEntry(binary(`\x00${unescape(encodeURIComponent('pässwörd'))}\x00`), { live: utf8 });
  assert.equal(accented.request.postData._masked, 'whole');
});

check('frames the page sends: a live value is masked in them; maskFrame takes the values too', () => {
  const r = M.maskFrame({ type: 'send', opcode: 1, data: `{"k":"${OTP}"}` }, LIVE);
  assert.equal(r.text, `{"k":"${OTP_MARK}"}`);
  assert.equal(M.maskFrame({ type: 'receive', opcode: 1, data: `{"k":"${OTP}"}` }, LIVE), null);
});

check('markers: [masked:<reason>], percent-encoded in URLs and forms, a JSON string in JSON, as it is in headers and XML', () => {
  assert.equal(M.marker('password'), PW);
  assert.equal(masked('{"pin":"1"}'), '{"pin":"[masked:pin]"}');
  assert.equal(masked('pin=1', 'application/x-www-form-urlencoded'), 'pin=%5Bmasked%3Apin%5D');
  assert.equal(masked('<a pin="1"/>', 'application/xml'), '<a pin="[masked:pin]"/>');
  assert.equal(M.RULES, 1);
});

// --- on-screen classification -------------------------------------------------------

check('cardsAllowed: the card rule does not apply under identifier names', () => {
  assert.equal(M.cardsAllowed('card', ''), true);
  assert.equal(M.cardsAllowed('orderId', ''), false);
  assert.equal(M.cardsAllowed('x', 'tracking'), false);
});

check('cardStart: whether a value could be a card number still being typed, its last digits to come', () => {
  for (const text of ['4111 1111 1111 111', '4111111111111', '5555-5555-5555-44', '378282246310', '601111111111111', '6011 1111 1111 1111 11']) assert.equal(M.cardStart(text), true, text);
  // Too short to tell, no brand's prefix, a brand with no longer numbers, not only digits, too long.
  for (const text of ['4111 1111 111', '9111111111111', '378282246310006', '4111 1111 1111 111x', '+4111111111111', '41111111111111111111', '']) assert.equal(M.cardStart(text), false, text);
});

check('cardIn: whether text holds a card number, whole or written in groups', () => {
  assert.equal(M.cardIn('4242 4242 4242 4242'), true);
  assert.equal(M.cardIn('4242424242424242'), true);
  assert.equal(M.cardIn('pay with 4242-4242-4242-4242 please'), true);
  assert.equal(M.cardIn('pay with 4242424242424242 please'), false);
  assert.equal(M.cardIn('4242 4242 4242 4241'), false);
  assert.equal(M.cardIn(`${'x'.repeat(5000)} 4242 4242 4242 4242`), false);
});

// --- leaves, for value links -------------------------------------------------

check('leavesOf reads a body as maskText does: JSON, urlencoded, multipart, XML, GraphQL, by type or by how it reads', () => {
  const values = (r) => r.leaves.map((l) => [l.path, l.value]);
  const json = M.leavesOf('{"post":{"title":"Spring","n":12,"draft":true},"tags":["a","b"]}');
  assert.equal(json.format, 'json');
  same(values(json), [['$.post.title', 'Spring'], ['$.post.n', '12'], ['$.tags[0]', 'a'], ['$.tags[1]', 'b']]);
  const form = M.leavesOf('post%5Btitle%5D=Spring+update&q=a%20b', 'application/x-www-form-urlencoded');
  assert.equal(form.format, 'form');
  same(values(form), [['post[title]', 'Spring update'], ['q', 'a b']]);
  assert.equal(M.leavesOf('a=1&b=2').format, 'form');
  assert.equal(M.leavesOf('<post><title>Spring</title></post>').format, 'xml');
  assert.equal(M.leavesOf('mutation { addTag(name: "spring") { id } }', 'application/graphql').format, 'graphql');
  same(values(M.leavesOf('mutation { addTag(name: "spring") { id } }', 'application/graphql')), [['name', 'spring']]);
  assert.equal(M.leavesOf('hello there'), null);
  assert.equal(M.leavesOf(`{"a":"${'x'.repeat(M.PARSE_LIMIT)}"}`), null);
});

check('leavesOf gives booleans and file names only when asked, and masking reads neither', () => {
  const body = '{"password":true,"keep":false}';
  same(M.leavesOf(body).leaves, []);
  same(
    M.leavesOf(body, '', { booleans: true }).leaves.map((l) => [l.kind, l.path, l.value]),
    [['boolean', '$.password', 'true'], ['boolean', '$.keep', 'false']],
  );
  assert.equal(masked(body), body);
  const type = 'multipart/form-data; boundary=XyZ';
  const multipart = [
    '--XyZ',
    'Content-Disposition: form-data; name="post[cover]"; filename="cover %22one%22.png"',
    'Content-Type: image/png',
    '',
    'PNGBYTES',
    '--XyZ',
    'Content-Disposition: form-data; name="caption"',
    '',
    'A caption',
    '--XyZ--',
    '',
  ].join('\r\n');
  same(M.leavesOf(multipart, type).leaves.map((l) => [l.kind, l.path, l.value]), [['string', 'caption', 'A caption']]);
  same(
    M.leavesOf(multipart, type, { files: true }).leaves.map((l) => [l.kind, l.path, l.value]),
    [['file', 'post[cover]', 'cover "one".png'], ['string', 'caption', 'A caption']],
  );
  // A file named like a credential is a file, not a value the key-name rule reads.
  const password = multipart.replace('name="post[cover]"', 'name="password"');
  assert.equal(masked(password, type), password);
});

check('nestedLeaves reads a string one level down, as the masker does: JSON, a GraphQL query, urlencoded fields', () => {
  same(plain(M.nestedLeaves('{"id":7}', 'variables')), { format: 'json', leaves: [{ kind: 'number', name: 'id', parent: '', path: '$.id', value: '7' }] });
  assert.equal(M.nestedLeaves('query Q { post(slug: "spring") { id } }', 'query').format, 'graphql');
  assert.equal(M.nestedLeaves('query Q { post(slug: "spring") { id } }', 'note'), null);
  assert.equal(M.nestedLeaves('a=1&b=2', 'data').format, 'form');
  assert.equal(M.nestedLeaves('just words', 'data'), null);
});

check('the masker is a classic script that defines netcaptureMask and nothing else', () => {
  const keys = Object.keys(context).filter((k) => !['atob', 'btoa'].includes(k));
  same(keys, ['netcaptureMask']);
  assert.equal(Object.isFrozen(M), true);
});

{
  // What the page agent asks before it masks a value a page stored by what
  // was typed (page/agent.js): mayHoldLive() must say yes of every text in
  // which maskText() finds a live value, in every form it reads one, and
  // may say no of the rest. Values with what each encoding changes, each
  // written into text as pages write them.
  const values = ['@#é-Typed-3k!', 'p@ss w0rd"\\1', 'Tr0ub4dor&3', 'pä<ss>wörd\t2', ' padded-pw ', '€uro+pw12', 'plain-pass-99'];
  const live = M.liveValues(values.map((value) => ({ value, reason: 'password' })));
  const ascii = (json) => json.replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const xml = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const numeric = (v) => [...v].map((c) => `&#${c.codePointAt(0)};`).join('');
  const writers = {
    'as it is': (v) => v,
    'URI-encoded': (v) => encodeURIComponent(v),
    'with + for spaces': (v) => encodeURIComponent(v).replace(/%20/g, '+'),
    'a form field': (v) => `step=2&v=${encodeURIComponent(v)}`,
    'a query': (v) => `/storage?step=2&v=${encodeURIComponent(v)}`,
    'a URL': (v) => `https://blog.example.com/back?v=${encodeURIComponent(v)}`,
    'a JSON leaf': (v) => JSON.stringify({ step: 2, v }),
    'a JSON leaf, escapes for what is not ASCII': (v) => ascii(JSON.stringify({ step: 2, v })),
    'a JSON leaf, every character an escape': (v) => `{"v":"${[...v].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}"}`,
    'JSON in a JSON string': (v) => JSON.stringify({ state: JSON.stringify({ v }) }),
    'a form in a JSON string': (v) => JSON.stringify({ q: `a=1&v=${encodeURIComponent(v)}` }),
    'a URL in a JSON leaf': (v) => JSON.stringify({ next: `https://blog.example.com/?v=${encodeURIComponent(v)}` }),
    'XML text': (v) => `<s><v>${xml(v)}</v></s>`,
    'XML text, numeric references': (v) => `<s><v>${numeric(v)}</v></s>`,
    'XML across CDATA sections': (v) => `<s><v><![CDATA[${v.slice(0, 3)}]]><![CDATA[${v.slice(3)}]]></v></s>`,
    'an XML attribute': (v) => `<s v="${xml(v)}"/>`,
    'a form, numeric references': (v) => `v=${encodeURIComponent(numeric(v))}`,
    'text of no format': (v) => `remember: ${v} ok`,
    'text of no format, JSON-escaped': (v) => `said "${JSON.stringify(v).slice(1, -1)}" then`,
    'text of no format, XML-escaped': (v) => `said ${xml(v)} then`,
    'a GraphQL query in JSON': (v) => JSON.stringify({ query: `mutation { login(v: ${JSON.stringify(v)}) { ok } }` }),
  };
  const missed = [];
  for (const value of values) {
    for (const [how, write] of Object.entries(writers)) {
      const text = write(value);
      const found = M.maskText(text, '', live).masked.some((m) => m.live !== undefined);
      if (found && !M.mayHoldLive(text, live)) missed.push(`${how}: ${JSON.stringify(text)}`);
    }
  }
  check('mayHoldLive() says yes of every text in which maskText() finds a typed value, in every form it reads one: URI-encoded, in a form or a query, JSON with escapes, XML references and CDATA', () => assert.deepEqual(missed, []));
  check('and of the forms the masker reads, a page writes each of the values here in a way it finds in most', () => {
    const found = Object.entries(writers).filter(([, write]) => values.every((v) => M.maskText(write(v), '', live).masked.some((m) => m.live !== undefined)));
    assert.ok(found.length >= Object.keys(writers).length - 3, `found in ${found.map(([how]) => how).join(', ')}`);
  });
  check('mayHoldLive() says no of text with nothing that escapes and none of the values, and yes of one that holds the shortest of the values as it is', () => {
    const states = M.liveValues(['pass', 'passw', 'passwo', 'password'].map((value) => ({ value, reason: 'password' })));
    assert.equal(M.mayHoldLive('{"theme":"dark","seen":3}', states), false);
    assert.equal(M.mayHoldLive('my-passport-9', states), true);
    assert.equal(M.mayHoldLive('pa%73s', states), true);
    assert.equal(M.mayHoldLive('a%20b', states), false);
    assert.equal(M.mayHoldLive('anything', M.liveValues([])), false);
    assert.equal(M.mayHoldLive('anything', null), false);
  });
}

{
  // What the page agent masks costs the page's main thread (§18 risk 3):
  // once a credential is typed, a stored value goes to the masker only
  // when it could hold a state of it, not whenever it holds an escape, as
  // nearly every JSON with strings in it, URL, form and piece of markup a
  // page stores does. Each value here is a few hundred KB of what pages
  // store, rewritten at each action, and holds none of the states.
  const typed = 'C@rr3ct-Horse-9';
  const live = M.liveValues([...typed].map((_, i) => ({ value: typed.slice(0, i + 1), reason: 'password' })));
  const rows = Array.from({ length: 3000 }, (_, i) => ({ id: i, title: `Post "${i}"`, body: `line one\nline two ${i}`, url: `https://blog.example.com/p/${i}?ref=a%20b&next=%2Fhome%3Ftab%3D2`, meta: JSON.stringify({ k: `k${i}`, at: '10:42' }) }));
  const heavy = {
    'a JSON state with nested JSON strings, line breaks and URL-encoded URLs': JSON.stringify({ rows }),
    'that as a JSON string, as JSON.stringify() writes a stored state again': JSON.stringify(JSON.stringify({ rows })),
    'a form with URL-encoded URLs and text': rows.map((r) => `u${r.id}=${encodeURIComponent(`${r.url} é ${r.title}`)}`).join('&'),
    'markup with references': rows.map((r) => `<p class="c${r.id}">${r.title} &amp; more &lt;b&gt; &#39;x&#39; &quot;q&quot;</p>`).join(''),
    'JSON as HTML-safe encoders write it': JSON.stringify({ rows }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026'),
    'JSON with escaped slashes': JSON.stringify({ rows }).replace(/\//g, '\\/'),
  };
  check('a value that holds escapes, but none that could read as a state of what was typed, is not handed to the masker, however long', () => {
    for (const [how, text] of Object.entries(heavy)) {
      assert.ok(text.length > 100_000, how);
      assert.equal(M.mayHoldLive(text, live), false, how);
      assert.equal(M.maskStored(text, live, { liveOnly: true }), null, how);
    }
  });
  // Each a few characters inside text like the above, so that one look in all of it finds them.
  const holds = {
    'a state as it is': `{"a":"x","b":"C@rr3"}`,
    'one an escape of one of its characters writes': `{"b":"C%40rr3"}`,
    'JSON escapes of all of them': `{"b":"\\u0043\\u0040\\u0072\\u0072"}`,
    'numeric references': `<v>&#67;&#64;&#x72;&#114;</v>`,
    'URI-encoded twice, read as a form in a form': `s=${encodeURIComponent(`v=${encodeURIComponent('C@rr')}`)}`,
    'a percent sign from a JSON escape': `{"q":"v=C\\u002540rr"}`,
    'a backslash from %5C, then JSON': `s=${encodeURIComponent('{"v":"C\\u0040rr"}')}`,
    'an ampersand from %26 before #': `v=C%26%2364;rr`,
    'a semicolon from %3B ending a reference': `v=C&#64%3Brr`,
    'a name XML does not define, in XML': `<v>C&commat;rr</v>`,
    'CDATA sections, which XML reads across': `note C@<![CDATA[rr]]>3 end`,
    'a comment XML reads across': `<v>C@<!-- x -->rr3</v>`,
    'a typed character above 0x7F, URI-encoded': ['é-pass', `v=${encodeURIComponent('é-pa')}`],
  };
  check('and is when it could, by an escape of one of its characters, an escape read from escapes, markup XML reads across, or a reference to any character in XML', () => {
    for (const [how, sample] of Object.entries(holds)) {
      const [value, text] = Array.isArray(sample) ? sample : [typed, sample];
      const states = M.liveValues([...value].map((_, i) => ({ value: value.slice(0, i + 1), reason: 'password' })));
      // Alone, and at the end of a long text of the same shape, which the look reads to its end.
      const long = text.startsWith('<') ? text + heavy['markup with references'] : heavy['a JSON state with nested JSON strings, line breaks and URL-encoded URLs'] + text;
      assert.equal(M.mayHoldLive(text, states), true, how);
      assert.equal(M.mayHoldLive(long, states), true, `${how}, at the end of a long text`);
    }
  });
  check('an escape a later reading makes of what an earlier one read is read as what it makes: URI-encoded twice, a space; a reference escaped, a quote', () => {
    assert.equal(M.mayHoldLive(`v=${encodeURIComponent('https://blog.example.com/?q=a b')}`.replace(/%/g, '%25'), live), false);
    assert.equal(M.mayHoldLive('<p>it&amp;#39;s</p>', live), false);
    assert.equal(M.mayHoldLive(JSON.stringify(JSON.stringify({ html: '\u003cb\u003e' })), live), false);
    assert.equal(M.mayHoldLive(`v=${encodeURIComponent(encodeURIComponent('C@rr'))}`, live), true);
    assert.equal(M.mayHoldLive('<p>&amp;#67;@rr</p>', live), true);
  });
  check('a reference to a name XML does not define reads as any character only in what is read as XML', () => {
    assert.equal(M.mayHoldLive('note C&commat;rr3 here', live), false);
    assert.equal(M.mayHoldLive('<p>note C&commat;rr3</p>', live), true);
    assert.equal(M.mayHoldLive(JSON.stringify('<p>note C&commat;rr3</p>'), live), true);
  });

  // Every text the masker finds a state in, the look says it could: texts
  // made of pieces of what was typed, each character as it is or written
  // as an escape the masker reads, and of what text around such values
  // holds, in a body of JSON, a JSON string, XML or a form, or none.
  let seed = 20261029;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = (list) => list[Math.floor(random() * list.length)];
  const hex = (n, width) => n.toString(16).toUpperCase().padStart(width, '0');
  const bytes = (c) => [...new TextEncoder().encode(c)];
  const escapes = [
    (c) => bytes(c).map((b) => `%${hex(b, 2)}`).join(''),
    (c) => `%u${hex(c.charCodeAt(0), 4)}`,
    (c) => `\\u${hex(c.charCodeAt(0), 4).toLowerCase()}`,
    (c) => `\\u{${c.codePointAt(0).toString(16)}}`,
    (c) => `&#${c.codePointAt(0)};`,
    (c) => `&#x${c.codePointAt(0).toString(16)};`,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c] ?? c,
    (c) => ({ '"': '\\"', '\\': '\\\\', '/': '\\/' })[c] ?? c,
    (c) => bytes(c).map((b) => `%25${hex(b, 2)}`).join(''),
    (c) => `\\u0025${hex(c.codePointAt(0) & 0xff, 2)}`,
    (c) => `%5Cu${hex(c.charCodeAt(0), 4)}`,
    (c) => `&amp;#${c.codePointAt(0)};`,
    (c) => `%26%23${c.codePointAt(0)}%3B`,
    (c) => `&#37;${hex(c.codePointAt(0) & 0xff, 2)}`,
    (c) => (c.codePointAt(0) <= 0xff ? `%${hex(c.codePointAt(0), 2)}` : c),
  ];
  const around = ['{"v":"', '"}', '"', '&', '=', '&v=', '<v>', '</v>', '<![CDATA[', ']]>', '<!--', '-->', '<?p ', '?>', '\\', '%', '+', ' ', '\n', ';', '#', '&nbsp;', '\\"', '\\\\', '%22', '%20', '%26', '\\u0022', '\\u003c', '&amp;', '&lt;', '{', '}', ':', ',', '\u0085'];
  const passwords = ['C@rr3ct-Horse', 'hunter22pw', 'p4ss/w0rd', 'Tr0ub4dor&3', 'ab"cd\\ef', 'é-pässwörd', 'x%41y+z<9>', 'zz;yy#ww{1}', "it's-a:b.c_d", 'Pa55 word!?'];
  const missed = [];
  let found = 0;
  let passed = 0;
  for (let n = 0; n < 4000; n++) {
    const value = [...pick(passwords)];
    const states = M.liveValues(value.map((_, i) => ({ value: value.slice(0, i + 1).join(''), reason: 'password' })));
    const parts = [];
    for (let k = 2 + Math.floor(random() * 8); k > 0; k--) {
      const r = random();
      if (r < 0.45) {
        const from = random() < 0.5 ? 0 : Math.floor(random() * value.length);
        const to = random() < 0.5 ? value.length : Math.min(value.length, from + 1 + Math.floor(random() * 6));
        parts.push(value.slice(from, to).map((c) => (random() < 0.35 ? pick(escapes)(c) : c)).join(''));
      } else if (r < 0.8) parts.push(pick(around));
      else parts.push(pick(escapes)(pick([...'aZ09%\\&#;{}<!?[-:._/"\'+ =@é€', ...value])));
    }
    let text = parts.join('');
    const wrap = random();
    if (wrap < 0.15) text = JSON.stringify(text);
    else if (wrap < 0.25) text = JSON.stringify({ v: text });
    else if (wrap < 0.32) text = `<s><v>${text}</v></s>`;
    else if (wrap < 0.38) text = `a=1&v=${text}`;
    const finds = M.maskStored(text, states, { liveOnly: true }) !== null || M.maskText(text, '', states).masked.some((m) => m.live !== undefined);
    const may = M.mayHoldLive(text, states);
    if (finds) found += 1;
    if (!may) passed += 1;
    if (finds && !may) missed.push(text);
  }
  check('of thousands of texts made of what was typed, as it is and in escapes, and of what text around it holds, the look says yes of every one the masker finds a state in, and no of others', () => {
    assert.deepEqual(missed, []);
    assert.ok(found > 200 && passed > 150, `found in ${found}, passed over ${passed}`);
  });
}

{
  // The page agent masks by the values typed alone (liveOnly), as the
  // worker masks every value after it, by the names of credentials and
  // card numbers too (activity.js maskValue()): what the two leave is what
  // the masker leaves of the value read whole.
  const typed = 'C@rr3ct-Horse-9';
  const live = M.liveValues([...typed].map((_, i) => ({ value: typed.slice(0, i + 1), reason: 'password' })));
  const card = '4111 1111 1111 1111';
  const texts = [
    JSON.stringify({ password: 'C@rr3ct', note: `pay ${card} now`, v: 'C@rr3' }),
    JSON.stringify(JSON.stringify({ pin: '1234', q: `password=${encodeURIComponent('C@rr3ct')}&a=1` })),
    `token=abc&v=${encodeURIComponent('C@rr')}&card=${encodeURIComponent(card)}`,
  ];
  const worker = (key, value) => {
    const reason = M.keyReason(key, '', value);
    if (reason) return { masked: reason };
    const r = M.maskStored(value, null);
    return r?.masked ? { masked: r.masked } : (r?.text ?? value);
  };
  const agent = (value, liveOnly) => {
    const r = M.maskStored(value, live, { liveOnly });
    return r?.masked ? { masked: r.masked } : (r?.text ?? value);
  };
  check('the page agent masks the values typed alone, and the worker the names and card numbers after it, as the masker masks the value whole', () => {
    for (const text of texts) {
      const alone = agent(text, true);
      assert.equal(typeof alone === 'string' && alone.includes(card.replace(/ /g, '')), false);
      assert.ok(typeof alone !== 'string' || alone.includes('1111') || !text.includes('1111'), 'card numbers are left to the worker');
      same(worker('state', alone), plain(worker('state', agent(text, false))), text);
    }
  });
}

{
  // What a page stores, as the page agent and the worker mask it
  // (page/agent.js, activity.js): a page that keeps a password field in
  // localStorage at each input stores each state of it, as the page writes
  // a value: as it is, URI-encoded, or as JSON.stringify() writes it,
  // quotes and all, as a useLocalStorage-style hook does.
  const typed = 'C@rr3ct-Horse é+x';
  const states = new Map([...typed].map((_, i) => [typed.slice(0, i + 1), 'password']));
  const live = M.liveValues([...states].map(([value, reason]) => ({ value, reason })));
  const ascii = (json) => json.replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const whole = {
    'as it is': (v) => v,
    'padded': (v) => ` ${v}\n`,
    'URI-encoded': (v) => encodeURIComponent(v),
    'URI-encoded, + for spaces': (v) => encodeURIComponent(v).replace(/%20/g, '+'),
    'as JSON.stringify() writes it': (v) => JSON.stringify(v),
    'as JSON.stringify() writes it, escapes for what is not ASCII': (v) => ascii(JSON.stringify(v)),
    'JSON-escaped, without quotes': (v) => JSON.stringify(v).slice(1, -1),
  };
  const missed = [];
  for (const state of states.keys()) {
    for (const [how, write] of Object.entries(whole)) if (M.storedReason(write(state), live, states) !== 'password') missed.push(`${how}: ${JSON.stringify(write(state))}`);
  }
  check('a stored value is masked whole when it is a state a credential field held, however short, in each way a page writes a value whole', () => assert.deepEqual(missed, []));
  check('by the live values alone, as the worker masks, from 4 characters on', () => {
    for (const [how, write] of Object.entries(whole)) {
      assert.equal(M.storedReason(write('C@rr'), live), 'password', how);
      assert.equal(M.storedReason(write('C@r'), live), null, how);
    }
  });
  check('and not when it is other text, or holds a state only in part', () => {
    for (const other of ['"C@rx"', 'C%40rx', '"dark"', '"C@rr', '{"v":"C@rr"}', 'x=C%40rr', '', '%E0%A4%A']) assert.equal(M.storedReason(other, live, states), null, other);
    assert.equal(M.storedReason('"C@rr"', null, null), null);
  });
  check('a JSON string is read as what it holds: JSON or a form in it holding a typed value of 4 or 5 characters has it masked there, the rest as it was', () => {
    same(M.maskStored(JSON.stringify(JSON.stringify({ v: 'C@rr', n: 1 })), live), { text: JSON.stringify(JSON.stringify({ v: PW, n: 1 })) });
    same(M.maskStored(JSON.stringify(`a=1&v=${encodeURIComponent('C@rr3')}`), live), { text: JSON.stringify(`a=1&v=${PW_URL}`) });
  });
  check('and text in it, a typed value of 6 characters or more, and as a body is, by the names of credentials, its closing quote kept', () => {
    same(M.maskStored(JSON.stringify('note C@rr3ct ok'), live), { text: JSON.stringify(`note ${PW} ok`) });
    same(M.maskStored(JSON.stringify('password=hunter2'), null), { text: JSON.stringify(`password=${PW_URL}`) });
    assert.equal(M.maskStored('"dark"', live), null);
    assert.equal(M.maskStored('{"theme":"dark"}', live), null);
  });
}

{
  // A stored value that holds a typed value as typed where no reading of
  // the masker reaches it: deeper than one level inside a string, or in a
  // key. The masker reads a request body as deep, and leaves it there.
  const typed = 'hunter22pw';
  const live = M.liveValues([...typed].map((_, i) => ({ value: typed.slice(0, i + 1), reason: 'password' })));
  const shapes = {
    'XML in a JSON leaf': JSON.stringify({ x: `<r><v>${typed}</v></r>` }),
    'JSON, URI-encoded whole': encodeURIComponent(JSON.stringify({ v: typed })),
    'that in a JSON leaf': JSON.stringify({ s: encodeURIComponent(JSON.stringify({ v: typed })) }),
    'a URL in a form field in a JSON leaf': JSON.stringify({ q: `next=${encodeURIComponent(`https://example.com/?v=${typed}`)}` }),
    'JSON three deep': JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ c: typed }) }) }),
    'a JSON key': JSON.stringify({ [typed]: 1 }),
    'after a JSON escape': JSON.stringify({ note: `line\n${typed}` }),
  };
  check('a stored value that still holds a typed value of 6 characters or more as typed, where the masker reads none, is masked whole', () => {
    for (const [how, text] of Object.entries(shapes)) {
      assert.equal(M.maskText(text, '', live).text.includes(typed), true, `the masker leaves it, ${how}`);
      same(M.maskStored(text, live), { masked: 'password' }, how);
    }
    // Read as what it holds, a JSON string that holds them so is too.
    same(M.maskStored(JSON.stringify(shapes['XML in a JSON leaf']), live), { masked: 'password' });
  });
  check('but not one that holds it inside a word, nor one whose every hold of it the masker masked', () => {
    assert.equal(M.maskStored(JSON.stringify({ x: '<v>hunters</v>', y: 'xhunter22' }), live), null);
    same(M.maskStored(JSON.stringify({ v: typed, w: typed }), live), { text: JSON.stringify({ v: PW, w: PW }) });
    assert.equal(M.maskStored(JSON.stringify({ x: `<v>${typed}</v>` }), M.liveValues([{ value: 'hunt', reason: 'password' }])), null);
  });
}

console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
