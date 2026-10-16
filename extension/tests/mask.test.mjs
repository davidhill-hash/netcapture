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

check('markers: [masked:<reason>], percent-encoded in URLs and forms, a JSON string in JSON, as it is in headers and XML', () => {
  assert.equal(M.marker('password'), PW);
  assert.equal(masked('{"pin":"1"}'), '{"pin":"[masked:pin]"}');
  assert.equal(masked('pin=1', 'application/x-www-form-urlencoded'), 'pin=%5Bmasked%3Apin%5D');
  assert.equal(masked('<a pin="1"/>', 'application/xml'), '<a pin="[masked:pin]"/>');
  assert.equal(M.RULES, 1);
});

check('the masker is a classic script that defines netcaptureMask and nothing else', () => {
  const keys = Object.keys(context).filter((k) => !['atob', 'btoa'].includes(k));
  same(keys, ['netcaptureMask']);
  assert.equal(Object.isFrozen(M), true);
});

console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
