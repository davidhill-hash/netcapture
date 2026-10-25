// Credential masking in a real Chrome: what a person types into a login form
// or a card form, and a page sends on, never reaches the extension's storage
// or the server, while every byte around it is recorded as it was sent. With
// Mask credentials off, it is recorded as sent.
//
//   node test/e2e/scenarios/masking.mjs
//
// A fresh profile, whose Mask credentials setting is never written, so it is
// on as a missing key reads. First the popup's one-time notice, owed here for
// the check, dismissed while a refresh of the popup is under way. Then one
// capture on blog.example.test:
//
//   1. /login's POST form, typed in: a urlencoded body with a CSRF token;
//   2. /login's GET form, which puts the password in /welcome's URL. The
//      welcome page loads an image and fetches JSON, whose requests carry
//      that URL as their Referer and initiator, and its HAR page is titled
//      with it;
//   3. from the page: a JSON login body with a password, a card number under
//      a neutral name, a card number written in groups inside a note, large
//      integers and 1.50; a JSON login body sent as urlencoded, as jQuery
//      sends one by default, whose params hold it as a name; a text/plain
//      form body, as <form enctype="text/plain"> sends one, whose password
//      holds a space, ';' and a quote; a GraphQL mutation with a card number
//      written in groups inside a string argument; a urlencoded card form (cardNumber, cvc, and an
//      order reference that passes the card rule but is an identifier); a
//      GET with a one-time code and a machine-issued token in its query
//      string; a request with Basic credentials; a WebSocket frame with a
//      password, a large integer and a chat message holding a card number in
//      groups followed by its security code, to a socket that echoes nothing;
//      an XML login body: a password written half in a CDATA section and
//      half as text with a reference, a PIN in JSON held in an attribute,
//      whose quotes are &quot;, and a card number written as decimal and hex
//      character references; and a FormData with a Blob of JSON holding a
//      password, which Chrome sends as a file part named "blob".
//
// The fixture site keeps the body each request brought (row.body) and echoes
// no credential, so a secret found in the HAR can only have come from a
// request, and each recorded body can be compared byte for byte with what was
// sent: the same, but for the secrets. Then a capture with Actions on, in
// which a password typed on /xml-login is sent as XML under names that say
// nothing of it, in each way a page writes a value into XML: through
// XMLSerializer, as character references, in CDATA sections, also in a body
// over 1,000,000 characters, which the masker does not parse, and as JSON in
// a FormData's Blob part; and one typed
// on /legacy-login, a page in windows-1252, whose urlencoded, text/plain and
// multipart forms Chrome writes in that charset, the characters it has not
// as character references, with a password of the page's own. Then a
// capture with the setting off, which records the same kinds of request as
// they were sent.

import { joinChannel } from '../../../cli/lib/normalise.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const MASKED = {
  password: '%5Bmasked%3Apassword%5D',
  otc: '%5Bmasked%3Aone-time-code%5D',
  card: '%5Bmasked%3Acard%5D',
  cvc: '%5Bmasked%3Acard-security-code%5D',
};

/** A card number of `length` digits starting with `prefix`, random in between, that passes the Luhn check. */
function cardNumber(prefix, length = 16) {
  let body = prefix;
  while (body.length < length - 1) body += String(Math.floor(Math.random() * 10));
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
const grouped = (n) => n.match(/.{1,4}/g).join(' ');

/** What a run sends: the secrets, and the requests that carry them. */
function fixture(run, tag) {
  const s = {
    tag,
    formPassword: `form-pw-${run}`,
    getPassword: `get-pw-${run}`,
    jsonPassword: `json-pw-${run}`,
    jqPassword: `jq-pw-${run}`,
    blobPassword: `blob-pw-${run}`,
    plainTail: `staple-${tag}-${run}`,
    basicPassword: `basic-pw-${run}`,
    wsPassword: `ws-pw-${run}`,
    otp: `otp-${run}`,
    machineToken: `machine-token-${run}`,
    formCard: cardNumber('4'),
    jsonCard: cardNumber('55'),
    noteCard: cardNumber('4'),
    gqlCard: cardNumber('4'),
    // Mastercard numbers have 16 digits only, so the 19 the code makes with it are no card number.
    wsCard: cardNumber('55'),
    orderRef: cardNumber('4'),
    cvc: '739',
    wsToken: `ws-${tag}-${run}`,
    xmlHead: `xml-head-${run}`,
    xmlTail: `xml-tail-${run}`,
    xmlPin: `xml-pin-${run}`,
    xmlCard: cardNumber('4'),
  };
  s.jsonBody =
    `{"user":{"email":"ada@example.com","password":${JSON.stringify(s.jsonPassword)}},"payment":{"value":"${s.jsonCard}"},` +
    `"amount":1.50,"orderId":9007199254740993123,"remember":true,"none":null,"empty":"","note":"card ${grouped(s.noteCard)} on file"}`;
  s.jqBody = `{"username":"ada","password":${JSON.stringify(s.jqPassword)}}`;
  s.blobJson = `{"email":"ada@example.com","password":${JSON.stringify(s.blobPassword)},"n":12345678901234567890}`;
  s.plainPassword = `plain-pw-${run} horse;battery'${s.plainTail}`;
  s.plainBody = `user=ada\r\npassword=${s.plainPassword}\r\n`;
  s.gqlBody = JSON.stringify({ operationName: 'AddNote', query: `mutation AddNote { addNote(text: "card ${grouped(s.gqlCard)} on file") { id } }` });
  s.payBody = `cardNumber=${s.formCard}&cvc=${s.cvc}&holder=Ada+Lovelace&amount=1.50&orderRef=${s.orderRef}&next=%2Fhome+page%20x`;
  s.verifyQuery = `kind=verify-${tag}&otp=${s.otp}&token=${s.machineToken}&next=%2Fhome+page`;
  s.wsFrame = `{"type":"auth","password":${JSON.stringify(s.wsPassword)},"n":12345678901234567890,"text":"my card is ${grouped(s.wsCard)} ${s.cvc}"}`;
  s.basic = `Basic ${Buffer.from(`ada:${s.basicPassword}`).toString('base64')}`;
  // The card number's digits as references, decimal and hex in turn.
  s.xmlCardReferences = [...s.xmlCard].map((d, i) => (i % 2 ? `&#x${d.charCodeAt(0).toString(16)};` : `&#${d.charCodeAt(0)};`)).join('');
  s.xmlPassword = `${s.xmlHead}&${s.xmlTail}`;
  s.xmlBody =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<login xmlns:a="urn:example:auth" a:remember="yes"><user>ada &amp; co</user>` +
    `<password><![CDATA[${s.xmlHead}]]>&amp;${s.xmlTail}</password>` +
    `<device data="{&quot;pin&quot;:&quot;${s.xmlPin}&quot;,&quot;n&quot;:12345678901234567890,&quot;amount&quot;:1.50}"/>` +
    `<pay>${s.xmlCardReferences}</pay><note>fish &amp; chips &#x26; peas</note></login>`;
  s.xmlMasked = s.xmlBody
    .replace(/<password>.*<\/password>/, '<password>[masked:password]</password>')
    .replace(`&quot;${s.xmlPin}&quot;`, '&quot;[masked:pin]&quot;')
    .replace(s.xmlCardReferences, '[masked:card]');
  return s;
}

/** The secrets a run's HAR must not hold when masking is on, in the forms a request could carry them in. */
function secretsOf(s) {
  const plain = [s.formPassword, s.getPassword, s.jsonPassword, s.jqPassword, s.blobPassword, s.plainPassword, s.plainTail, s.basicPassword, s.wsPassword, s.otp, s.formCard, s.jsonCard, s.noteCard, s.gqlCard, s.wsCard, s.xmlHead, s.xmlTail, s.xmlPin, s.xmlCard];
  return [...plain, ...plain.map(encodeURIComponent), grouped(s.noteCard), grouped(s.gqlCard), grouped(s.wsCard), s.basic.slice('Basic '.length), s.xmlCardReferences];
}

/** Send what step 3 sends, from `page`; resolves once the site has every request and the socket's frame. */
async function sendFromPage(page, site, s) {
  const statuses = await page.evaluate(async (f) => {
    const out = {};
    // Each body is read: Chrome reports a response finished only once it is.
    const status = async (res) => (await res.text(), res.status);
    const post = (kind, type, body) => fetch(`/api/sink?kind=${kind}`, { method: 'POST', headers: { 'content-type': type }, body }).then(status);
    out.json = await post(`json-${f.tag}`, 'application/json', f.jsonBody);
    out.jq = await post(`jq-${f.tag}`, 'application/x-www-form-urlencoded; charset=UTF-8', f.jqBody);
    const form = new FormData();
    form.append('note', 'hello');
    form.append('user', new Blob([f.blobJson], { type: 'application/json' }));
    out.blob = await fetch(`/api/sink?kind=blob-${f.tag}`, { method: 'POST', body: form }).then(status);
    out.plain = await post(`plain-${f.tag}`, 'text/plain', f.plainBody);
    out.gql = await post(`gql-${f.tag}`, 'application/json', f.gqlBody);
    out.pay = await post(`pay-${f.tag}`, 'application/x-www-form-urlencoded', f.payBody);
    out.xml = await post(`xml-${f.tag}`, 'application/xml', f.xmlBody);
    out.verify = await fetch(`/api/sink?${f.verifyQuery}`).then(status);
    out.basic = await fetch(`/api/sink?kind=basic-${f.tag}`, { headers: { authorization: f.basic } }).then(status);
    out.ws = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${location.host}/ws?quiet=1&token=${f.wsToken}`);
      window.__maskingSocket = ws;
      ws.onopen = () => {
        ws.send(f.wsFrame);
        resolve('sent');
      };
      ws.onerror = () => reject(new Error('socket error'));
    });
    return out;
  }, s);
  const socket = await h.waitFor(() => site.sockets.find((l) => l.path.includes(s.wsToken) && l.frames.length === 1), { what: 'the frame at the site' });
  // Closed from the page, so the socket's entry is filed before Stop.
  await page.evaluate(() => window.__maskingSocket.close(1000));
  await h.waitFor(() => socket.closedAt, { what: 'the socket closed' });
  return statuses;
}

const rowOf = (site, pred) => site.requests.find(pred);
const header = (entry, name) => entry?.request.headers.find((x) => x.name.toLowerCase() === name)?.value;
const maskedList = (entry) => (entry?._masked ?? []).map((m) => `${m.at} ${m.reason}`);

await h.scenario('masking', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const run = h.token('m');
  const origin = site.origin('blog');

  const stored = await ext.getSettings(['maskCredentials', 'maskNotice']);
  const idle = await ext.readPopup();
  t.check(
    'a fresh install masks credentials with the setting never written, and owes no notice',
    !('maskCredentials' in stored) && stored.maskNotice === 'seen' && idle.maskNotice === null && idle.privacy === 'Credentials masked · cookies kept',
    `stored ${JSON.stringify(stored)}, popup notice ${JSON.stringify(idle.maskNotice)}, privacy "${idle.privacy}"`,
  );

  // The notice, as a profile that recorded before masking is owed it, is
  // dismissed while a refresh of the popup that read it as owed is still
  // under way. The popup refreshes every second; here its reads of the
  // storage answer 2 s late, so that the click lands while one is.
  await ext.setSettings({ maskNotice: 'pending' });
  const popup = await ext.openPopup();
  await popup.waitForFunction(() => !document.querySelector('#maskNotice').classList.contains('hidden'), { polling: 50, timeout: 5000 });
  await popup.evaluate(() => {
    const local = chrome.storage.local;
    const get = local.get.bind(local);
    window.__ncNoticeReads = 0;
    local.get = (keys, ...rest) => {
      const notice = Boolean(keys && typeof keys === 'object' && 'maskNotice' in keys);
      if (notice) window.__ncNoticeReads++;
      return get(keys, ...rest).then(
        (value) =>
          new Promise((resolve) =>
            setTimeout(() => {
              if (notice) window.__ncNoticeReads--;
              resolve(value);
            }, 2000),
          ),
      );
    };
    const notice = document.querySelector('#maskNotice');
    window.__ncNoticeShown = 0;
    new MutationObserver(() => {
      if (!notice.classList.contains('hidden')) window.__ncNoticeShown++;
    }).observe(notice, { attributes: true, attributeFilter: ['class'] });
  });
  await popup.waitForFunction(() => window.__ncNoticeReads > 0, { polling: 50, timeout: 5000 });
  await popup.click('#maskNoticeOk');
  // Time for every refresh that read the notice as owed before the click to
  // paint, 2 s after its read.
  await h.observationWindow(3000);
  const afterOk = await popup.evaluate(() => ({ shownAgain: window.__ncNoticeShown, hidden: document.querySelector('#maskNotice').classList.contains('hidden') }));
  const noticeAfter = (await ext.getSettings(['maskNotice'])).maskNotice;
  await ext.closePopup();
  t.check(
    'OK hides the notice for good, also from a refresh of the popup under way when it was clicked',
    afterOk.shownAgain === 0 && afterOk.hidden && noticeAfter === 'seen',
    `${JSON.stringify(afterOk)}, stored ${JSON.stringify(noticeAfter)}`,
  );

  // --- masking on -------------------------------------------------------------
  t.section('masking on');
  const on = fixture(run, 'on');
  const page = await h.openPage(browser, site.url(`/login?token=${run}`));
  const started = await ext.startCapture({ label: 'masking-on', project: PROJECT });
  await ext.waitForAttached([await ext.tabIdOf(page)]);
  t.check('the popup says credentials are masked while recording', started.popup.privacy === 'Credentials masked · cookies kept', started.popup.privacy);

  await page.type('#post-user', 'ada');
  await page.type('#post-password', on.formPassword);
  await Promise.all([page.waitForNavigation(), page.click('#post-submit')]);
  await page.goto(site.url(`/login?token=${run}`));
  await page.type('#get-user', 'ada');
  await page.type('#get-password', on.getPassword);
  await Promise.all([page.waitForNavigation(), page.click('#get-submit')]);
  await h.pageDone(page);
  const statuses = await sendFromPage(page, site, on);
  t.check('every request of the page got its answer', Object.values(statuses).every((v) => v === 200 || v === 'sent'), JSON.stringify(statuses));
  await ext.waitForAllRecorded(['/welcome?', '/image.png', 'token=welcome', 'kind=json-on', 'kind=jq-on', 'kind=blob-on', 'kind=plain-on', 'kind=gql-on', 'kind=pay-on', 'kind=xml-on', 'kind=verify-on', 'kind=basic-on', `token=${on.wsToken}`], {
    server: ref,
    project: PROJECT,
  });

  const kept = await ext.storedText();
  const keptLeaks = secretsOf(on).filter((x) => kept.includes(x));
  t.check(
    "no secret is in the extension's storage: its queue, pages, state and settings",
    keptLeaks.length === 0 && kept.includes('kind=verify-on'),
    keptLeaks.length ? `found ${keptLeaks.join(', ')}` : `queue holds the requests: ${kept.includes('kind=verify-on')}`,
  );

  const stopped = await ext.stopCapture();
  const har = await h.cliGetHar(stopped.state.captureId, { url: ref.url, project: PROJECT });
  const text = JSON.stringify(har);
  const onLine = (await h.cli(['index', stopped.state.captureId], { url: ref.url })).split('\n')[0];
  t.check(
    "the capture's policy says credentials were masked, and by which rules, as the server keeps it and netcapture index prints it",
    started.state.policy?.maskCredentials === true &&
      started.state.policy.maskRules === 1 &&
      JSON.stringify(har.log._capture?.policy) === JSON.stringify(started.state.policy) &&
      onLine === 'policy: Network only · bodies text ≤2M · credentials masked · cookies kept',
    `${onLine}; ${JSON.stringify(har.log._capture?.policy)}`,
  );
  const leaks = secretsOf(on).filter((x) => text.includes(x));
  t.check('no secret is anywhere in the HAR the server returns', leaks.length === 0, leaks.length ? `found ${leaks.join(', ')}` : `${har.log.entries.length} entries`);
  const stays = [on.machineToken, on.orderRef, `csrf-${run}`, 'amount=1.50', '9007199254740993123', '12345678901234567890', 'ada@example.com'];
  const lost = stays.filter((x) => !text.includes(x));
  t.check('what is not a typed credential stays: a machine-issued token, an order reference, the CSRF token, numbers', lost.length === 0, lost.join(', ') || 'all there');

  const entries = har.log.entries;
  const find = (pred) => entries.find(pred);

  // 1. the POST form
  const formRow = rowOf(site, (r) => r.method === 'POST' && r.path === '/login');
  const form = find((e) => e.request.method === 'POST' && e.request.url === `${origin}/login`);
  const formSent = `csrf=csrf-${run}&user=ada&password=${on.formPassword}`;
  t.check(
    "the login form's body is what was sent, but for the password, in its text and params",
    formRow?.body === formSent &&
      form?.request.postData.text === formSent.replace(on.formPassword, MASKED.password) &&
      form.request.postData.params.find((p) => p.name === 'password')?.value === '[masked:password]' &&
      form.request.postData.params.find((p) => p.name === 'csrf')?.value === `csrf-${run}`,
    `site got ${JSON.stringify(formRow?.body)}, HAR has ${JSON.stringify(form?.request.postData)}`,
  );
  const length = header(form, 'content-length');
  t.check(
    'its bodySize, and its Content-Length when Chrome reports one, are the masked length, listed in _masked',
    form?.request.bodySize === Buffer.byteLength(form.request.postData.text) &&
      (length == null || (length === String(form.request.bodySize) && maskedList(form).includes('header:content-length length'))) &&
      maskedList(form).includes('body:password password'),
    `bodySize ${form?.request.bodySize}, content-length ${length}, _masked ${JSON.stringify(form?._masked)}`,
  );

  // 2. the GET form and what its page loaded
  const welcomeSent = `${origin}/welcome?user=ada&password=${on.getPassword}`;
  const welcomeMasked = welcomeSent.replace(on.getPassword, MASKED.password);
  const doc = find((e) => e.request.url.startsWith(`${origin}/welcome?`));
  const img = find((e) => e.request.url === `${origin}/image.png`);
  const items = find((e) => e.request.url === `${origin}/api/items.json?token=welcome`);
  // Its page is titled with its document's title, which holds no password.
  const welcomePage = har.log.pages.find((p) => p.id === doc?.pageref);
  t.check(
    "the GET login's URL and query string are masked, and its page is titled with its document's title",
    rowOf(site, (r) => r.path === welcomeSent.slice(origin.length)) &&
      doc?.request.url === welcomeMasked &&
      doc.request.queryString.find((q) => q.name === 'password')?.value === '[masked:password]' &&
      ['loading', 'done'].includes(welcomePage?.title) &&
      maskedList(doc).includes('url:password password'),
    `url ${doc?.request.url}, page "${welcomePage?.title}", _masked ${JSON.stringify(doc?._masked)}`,
  );
  t.check(
    'and so are the Referer and the initiator of what its page loaded',
    header(img, 'referer') === welcomeMasked &&
      img._initiator?.url === welcomeMasked &&
      header(items, 'referer') === welcomeMasked &&
      (items._initiator?.stack?.callFrames ?? []).every((f) => !f.url.includes('/welcome?') || f.url === welcomeMasked),
    `image referer ${header(img, 'referer')}, initiator ${img?._initiator?.url}; fetch referer ${header(items, 'referer')}`,
  );

  // 3. what the page sent
  const jsonRow = rowOf(site, (r) => r.path === '/api/sink?kind=json-on');
  const json = find((e) => e.request.url.endsWith('/api/sink?kind=json-on'));
  const jsonMasked = on.jsonBody
    .replace(JSON.stringify(on.jsonPassword), '"[masked:password]"')
    .replace(`"${on.jsonCard}"`, '"[masked:card]"')
    .replace(grouped(on.noteCard), '[masked:card]');
  t.check(
    'a JSON body keeps every byte but the secrets: 1.50, large integers, null, the note around the card number',
    jsonRow?.body === on.jsonBody && json?.request.postData.text === jsonMasked && json.request.bodySize === Buffer.byteLength(jsonMasked),
    `HAR has ${json?.request.postData.text}`,
  );
  t.check(
    'and lists each place it masked',
    JSON.stringify(maskedList(json).filter((m) => m.startsWith('body:'))) ===
      JSON.stringify(['body:$.user.password password', 'body:$.payment.value card', 'body:$.note card']),
    JSON.stringify(json?._masked),
  );
  const jq = find((e) => e.request.url.endsWith('/api/sink?kind=jq-on'));
  const jqMasked = on.jqBody.replace(JSON.stringify(on.jqPassword), '"[masked:password]"');
  t.check(
    'a JSON body sent as urlencoded is masked in its text and in its params, whose one name was the body',
    rowOf(site, (r) => r.path === '/api/sink?kind=jq-on')?.body === on.jqBody &&
      jq?.request.postData.text === jqMasked &&
      JSON.stringify(jq.request.postData.params) === JSON.stringify([{ name: jqMasked, value: '' }]) &&
      maskedList(jq).includes('body:$.password password'),
    `HAR has ${JSON.stringify(jq?.request.postData)}`,
  );
  const blob = find((e) => e.request.url.endsWith('/api/sink?kind=blob-on'));
  const blobSent = rowOf(site, (r) => r.path === '/api/sink?kind=blob-on')?.body ?? '';
  t.check(
    'a FormData with a Blob of JSON, which Chrome sends as a file part: the password in it is masked, every other byte as sent',
    blobSent.includes(`; filename="blob"\r\nContent-Type: application/json\r\n\r\n${on.blobJson}\r\n`) &&
      blob?.request.postData.text === blobSent.replace(JSON.stringify(on.blobPassword), '"[masked:password]"') &&
      blob.request.postData._encoding === undefined &&
      blob.request.bodySize === Buffer.byteLength(blob.request.postData.text) &&
      JSON.stringify(maskedList(blob).filter((m) => m.startsWith('body'))) === JSON.stringify(['body:user>$.password password']),
    `site got ${JSON.stringify(blobSent)}; HAR has ${JSON.stringify(blob?.request.postData)}, _masked ${JSON.stringify(blob?._masked)}`,
  );
  const plainEntry = find((e) => e.request.url.endsWith('/api/sink?kind=plain-on'));
  t.check(
    'a text/plain form body: the password is masked to the end of its line, spaces, ";" and quotes included',
    rowOf(site, (r) => r.path === '/api/sink?kind=plain-on')?.body === on.plainBody &&
      plainEntry?.request.postData.text === `user=ada\r\npassword=${MASKED.password}\r\n` &&
      maskedList(plainEntry).includes('body:password password'),
    `HAR has ${JSON.stringify(plainEntry?.request.postData.text)}`,
  );
  const gql = find((e) => e.request.url.endsWith('/api/sink?kind=gql-on'));
  t.check(
    'a card number written in groups inside a GraphQL string argument is masked, the rest of the query as sent',
    rowOf(site, (r) => r.path === '/api/sink?kind=gql-on')?.body === on.gqlBody &&
      gql?.request.postData.text === on.gqlBody.replace(grouped(on.gqlCard), '[masked:card]') &&
      maskedList(gql).includes('body:$.query>text card'),
    `HAR has ${gql?.request.postData.text}, _masked ${JSON.stringify(gql?._masked)}`,
  );
  const pay = find((e) => e.request.url.endsWith('/api/sink?kind=pay-on'));
  t.check(
    'a card form: the card number and the cvc are masked, the order reference and %20 and + are as sent',
    rowOf(site, (r) => r.path === '/api/sink?kind=pay-on')?.body === on.payBody &&
      pay?.request.postData.text === on.payBody.replace(on.formCard, MASKED.card).replace(`cvc=${on.cvc}`, `cvc=${MASKED.cvc}`),
    `HAR has ${pay?.request.postData.text}`,
  );
  const xml = find((e) => e.request.url.endsWith('/api/sink?kind=xml-on'));
  t.check(
    'an XML body: a password split over a CDATA section, a PIN in JSON in an attribute and a card number written as references are masked, every other byte as sent',
    rowOf(site, (r) => r.path === '/api/sink?kind=xml-on')?.body === on.xmlBody &&
      xml?.request.postData.text === on.xmlMasked &&
      xml.request.bodySize === Buffer.byteLength(on.xmlMasked) &&
      JSON.stringify(maskedList(xml).filter((m) => m.startsWith('body:'))) ===
        JSON.stringify(['body:/login/password password', 'body:/login/device/@data>$.pin pin', 'body:/login/pay card']),
    `HAR has ${xml?.request.postData.text}, _masked ${JSON.stringify(xml?._masked)}`,
  );
  const verify = find((e) => e.request.url.includes('kind=verify-on'));
  t.check(
    'a one-time code in a query string is masked; a machine-issued token is not',
    rowOf(site, (r) => r.path === `/api/sink?${on.verifyQuery}`) &&
      verify?.request.url === `${origin}/api/sink?${on.verifyQuery.replace(on.otp, MASKED.otc)}` &&
      verify.request.queryString.find((q) => q.name === 'otp')?.value === '[masked:one-time-code]' &&
      verify.request.queryString.find((q) => q.name === 'token')?.value === on.machineToken,
    `url ${verify?.request.url}`,
  );
  const basic = find((e) => e.request.url.endsWith('/api/sink?kind=basic-on'));
  const basicRow = rowOf(site, (r) => r.path === '/api/sink?kind=basic-on');
  t.check(
    'Basic credentials keep the user and lose the password',
    basicRow?.headers.authorization === on.basic &&
      header(basic, 'authorization') === `Basic ${Buffer.from('ada:[masked:password]').toString('base64')}` &&
      maskedList(basic).includes('header:authorization password'),
    `authorization ${header(basic, 'authorization')}`,
  );
  // The socket's handshake entry and segments, read as one.
  const socket = joinChannel(entries.filter((e) => e._resourceType === 'WebSocket' && e.request.url.includes(on.wsToken)));
  const frame = socket?._webSocketMessages?.find((m) => m.type === 'send');
  t.check(
    'a WebSocket frame the page sent is masked, its large integer and the security code after the card number as sent',
    site.sockets.find((l) => l.path.includes(on.wsToken))?.frames[0]?.data === on.wsFrame &&
      frame?.data === on.wsFrame.replace(JSON.stringify(on.wsPassword), '"[masked:password]"').replace(grouped(on.wsCard), '[masked:card]') &&
      maskedList(socket).includes('frame:0:$.password password') &&
      maskedList(socket).includes('frame:0:$.text card'),
    `frame ${frame?.data}, _masked ${JSON.stringify(socket?._masked)}`,
  );

  // --- a typed password sent as XML ----------------------------------------------
  t.section('typed values in XML and in a legacy charset');
  // Every character XML escapes, and "]]>", which a CDATA section cannot hold.
  const typed = `Tr0ub&<"'>]]>xpw${run}`;
  await page.goto(site.url(`/xml-login?token=${run}`));
  await page.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const tabId = await ext.tabIdOf(page);
  await ext.chooseRecording({ actions: true });
  const startedXml = await ext.startCapture({ label: 'masking-xml', project: PROJECT });
  await ext.waitForAttached([tabId]);
  const armed = async () =>
    (
      await ext.evaluate(async (tab) => {
        const results = await chrome.scripting.executeScript({ target: { tabId: tab }, func: () => globalThis.__netcapture?.state?.() ?? null });
        return results[0]?.result;
      }, tabId)
    )?.ready;
  await h.waitFor(armed, { what: 'the agent armed on /xml-login' });
  await page.click('#user');
  await page.keyboard.type('ada');
  await page.click('#pw');
  await page.keyboard.type(typed);
  await page.click('#sign-in');
  await page.waitForFunction(() => document.body.dataset.signedIn === '1', { polling: 50, timeout: 10_000 });
  await ext.waitForAllRecorded([`kind=xml-login-${run}`, `kind=xml-big-${run}`, `kind=xml-blob-${run}`], { server: ref, project: PROJECT });
  // ISO-8859-1 letters, a sign windows-1252 has at 0x80, and letters it has not.
  const legacyTyped = `p\u00e4ssw\u00f6rd\u20ac-\u043f\u0430\u0440\u043e\u043b\u044c-lpw${run}`;
  await page.goto(site.url(`/legacy-login?token=${run}`));
  await page.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  await h.waitFor(armed, { what: 'the agent armed on /legacy-login' });
  await page.click('#pw');
  await page.keyboard.type(legacyTyped);
  await page.click('#send');
  const legacyKinds = ['url', 'plain', 'multi'].map((id) => `kind=legacy-${id}-${run}`);
  await h.waitFor(() => legacyKinds.every((kind) => rowOf(site, (r) => r.path === `/legacy-sink?${kind}` && r.finishedAt)), { what: 'the three forms at the site' });
  await ext.waitForAllRecorded(legacyKinds, { server: ref, project: PROJECT });
  const keptXml = await ext.storedText();
  const stoppedXml = await ext.stopCapture();
  const harXml = await h.cliGetHar(stoppedXml.state.captureId, { url: ref.url, project: PROJECT });
  const sentXml = rowOf(site, (r) => r.path === `/api/sink?kind=xml-login-${run}`)?.body ?? '';
  const login = harXml.log.entries.find((e) => e.request.url.endsWith(`/api/sink?kind=xml-login-${run}`));
  // What the site got, each value that holds the password masked whole, the rest as it was.
  const xmlExpected = sentXml.replace(/<([kdhcs])>[\s\S]*?<\/\1>/g, '<$1>[masked:password]</$1>').replace(/<v k="[^"]*"\/>/, '<v k="[masked:password]"/>');
  t.check(
    'the page wrote the password in each way: &amp; and &quot; through XMLSerializer, decimal and hex references, CDATA sections, one split at "]]>"',
    startedXml.state.policy?.actions === true &&
      ['<u>ada</u>', 'Tr0ub&amp;&lt;', '&quot;', '&#38;&#60;&#34;&#39;&#62;', '&#x26;&#x3c;', `<c><![CDATA[Tr0ub&<"'>]]]]><![CDATA[>xpw${run}]]></c>`, `<s><![CDATA[Tr0u]]>b&amp;&lt;`].every((part) => sentXml.includes(part)),
    `site got ${sentXml}; policy actions ${startedXml.state.policy?.actions}`,
  );
  t.check(
    'the typed password is masked in every one of them, sent under names that say nothing of it, and every other byte is as sent',
    login?.request.postData.text === xmlExpected && login.request.bodySize === Buffer.byteLength(xmlExpected) && !xmlExpected.includes(`xpw${run}`),
    `HAR has ${login?.request.postData.text}`,
  );
  t.check(
    'and _masked lists each place, by the reason of the field it was typed into',
    JSON.stringify(maskedList(login).filter((m) => m.startsWith('body:'))) ===
      JSON.stringify(['body:/login/k password', 'body:/login/v/@k password', 'body:/login/d password', 'body:/login/h password', 'body:/login/c password', 'body:/login/s password']),
    JSON.stringify(login?._masked),
  );
  // The same body over 1,000,000 characters, which is not parsed: each value masked where it lies, which is the whole of it.
  const sentBig = rowOf(site, (r) => r.path === `/api/sink?kind=xml-big-${run}`)?.body ?? '';
  const big = harXml.log.entries.find((e) => e.request.url.endsWith(`/api/sink?kind=xml-big-${run}`));
  const bigExpected = sentBig.replace(/<([kdhcs])>[\s\S]*?<\/\1>/g, '<$1>[masked:password]</$1>').replace(/<v k="[^"]*"\/>/, '<v k="[masked:password]"/>');
  t.check(
    'in the same body over 1,000,000 characters, which is not parsed, it is masked in every one of them too',
    sentBig.length > 1_000_000 &&
      sentBig.replace(/<pad>x+<\/pad>/, '') === sentXml &&
      big?.request.postData.text === bigExpected &&
      big.request.bodySize === Buffer.byteLength(bigExpected) &&
      JSON.stringify(maskedList(big).filter((m) => m.startsWith('body'))) === JSON.stringify(['body password']),
    `site got ${sentBig.length} characters; HAR has ${big?.request.postData.text?.replace(/x{100,}/, '…')}, _masked ${JSON.stringify(big?._masked)}`,
  );
  // And as JSON in a FormData's Blob part, under a name that says nothing of it.
  const sentBlob = rowOf(site, (r) => r.path === `/api/sink?kind=xml-blob-${run}`)?.body ?? '';
  const xmlBlob = harXml.log.entries.find((e) => e.request.url.endsWith(`/api/sink?kind=xml-blob-${run}`));
  t.check(
    'and in the JSON of a FormData\'s Blob part, where it is masked as the value of k',
    sentBlob.includes(`"k":${JSON.stringify(typed)}`) &&
      xmlBlob?.request.postData.text === sentBlob.replace(JSON.stringify(typed), '"[masked:password]"') &&
      JSON.stringify(maskedList(xmlBlob).filter((m) => m.startsWith('body'))) === JSON.stringify(['body:user>$.k password']),
    `site got ${JSON.stringify(sentBlob)}; HAR has ${JSON.stringify(xmlBlob?.request.postData)}, _masked ${JSON.stringify(xmlBlob?._masked)}`,
  );
  const typedForms = [`xpw${run}`, encodeURIComponent(`xpw${run}`)];
  const xmlLeaks = typedForms.filter((x) => JSON.stringify(harXml).includes(x) || keptXml.includes(x));
  t.check('the typed password is nowhere in the HAR or in the extension\'s storage', xmlLeaks.length === 0, xmlLeaks.join(', ') || `${harXml.log.entries.length} entries, ${harXml.log._events?.length ?? 0} events`);

  // The page in windows-1252.
  const legacySent = Object.fromEntries(['url', 'plain', 'multi'].map((id) => [id, rowOf(site, (r) => r.path === `/legacy-sink?kind=legacy-${id}-${run}`)?.body ?? '']));
  const legacyEntry = (id) => harXml.log.entries.find((e) => e.request.url.endsWith(`/legacy-sink?kind=legacy-${id}-${run}`));
  const bodyOf = (entry) => (entry?.request.postData?._encoding === 'base64' ? Buffer.from(entry.request.postData.text, 'base64').toString('latin1') : entry?.request.postData?.text);
  const refs = '&#1087;&#1072;&#1088;&#1086;&#1083;&#1100;';
  t.check(
    'Chrome wrote each form in windows-1252, the letters it has not as references, and handed the text/plain and multipart bodies over as bytes',
    legacySent.url.includes(`k=p%E4ssw%F6rd%80-${encodeURIComponent(refs)}-lpw${run}&`) &&
      legacySent.url.includes(`password=gr%FCn-hpw${run}`) &&
      legacySent.plain.includes(`k=p\xe4ssw\xf6rd\x80-${refs}-lpw${run}\r\n`) &&
      legacySent.multi.includes(`\r\n\r\np\xe4ssw\xf6rd\x80-${refs}-lpw${run}\r\n`) &&
      legacyEntry('plain')?.request.postData._encoding === 'base64' &&
      legacyEntry('multi')?.request.postData._encoding === 'base64',
    `site got ${JSON.stringify(legacySent)}; encodings ${legacyEntry('plain')?.request.postData._encoding}, ${legacyEntry('multi')?.request.postData._encoding}`,
  );
  const legacyExpected = {
    url: legacySent.url.replace(/([&]?(?:k|password)=)[^&]*/g, `$1${MASKED.password}`),
    plain: legacySent.plain.replace(/^((?:k|password)=).*$/gm, `$1${MASKED.password}`),
    multi: legacySent.multi.replace(/(name="(?:k|password)"\r\n\r\n)[^\r]*/g, '$1[masked:password]'),
  };
  t.check(
    'the typed password and the password the page held are masked in each form, every other byte as Chrome sent it',
    ['url', 'plain', 'multi'].every((id) => legacyExpected[id] !== legacySent[id] && bodyOf(legacyEntry(id)) === legacyExpected[id]) &&
      legacyEntry('url').request.postData.params?.map((p) => `${p.name}=${p.value}`).join('&') === 'user=ada&k=[masked:password]&password=[masked:password]',
    JSON.stringify(Object.fromEntries(['url', 'plain', 'multi'].map((id) => [id, bodyOf(legacyEntry(id))]))),
  );
  t.check(
    'and _masked lists both fields of each',
    ['url', 'plain', 'multi'].every((id) => JSON.stringify(maskedList(legacyEntry(id)).filter((m) => m.startsWith('body:'))) === JSON.stringify(['body:k password', 'body:password password'])),
    JSON.stringify(['url', 'plain', 'multi'].map((id) => legacyEntry(id)?._masked)),
  );
  // The page's own password is in its HTML, a response body, which masking leaves; what was typed is in no response.
  const requests = JSON.stringify(harXml.log.entries.map((e) => e.request)) + harXml.log.entries.map(bodyOf).filter(Boolean).join('\n');
  const legacyLeaks = [
    ...[`lpw${run}`].filter((x) => JSON.stringify(harXml).includes(x) || requests.includes(x) || keptXml.includes(x)),
    ...[`hpw${run}`].filter((x) => requests.includes(x)),
  ];
  t.check(
    "neither is in any request of the HAR, its bodies read as bytes, and what was typed is nowhere in it or in the extension's storage",
    legacyLeaks.length === 0,
    legacyLeaks.join(', ') || 'none',
  );
  await ext.chooseRecording({ actions: false });

  // --- masking off --------------------------------------------------------------
  t.section('masking off');
  await ext.setSettings({ maskCredentials: false });
  const off = fixture(run, 'off');
  await page.goto(site.url(`/login?token=${run}-off`));
  const startedOff = await ext.startCapture({ label: 'masking-off', project: PROJECT });
  t.check('the popup says credentials are recorded', startedOff.popup.privacy === 'Credentials recorded · cookies kept', startedOff.popup.privacy);
  await page.type('#get-user', 'ada');
  await page.type('#get-password', off.getPassword);
  await Promise.all([page.waitForNavigation(), page.click('#get-submit')]);
  await h.pageDone(page);
  await sendFromPage(page, site, off);
  await ext.waitForAllRecorded(['token=welcome', 'kind=json-off', 'kind=jq-off', 'kind=blob-off', 'kind=plain-off', 'kind=gql-off', 'kind=xml-off', 'kind=verify-off', 'kind=basic-off', `token=${off.wsToken}`], { server: ref, project: PROJECT });
  const stoppedOff = await ext.stopCapture();
  const harOff = await h.cliGetHar(stoppedOff.state.captureId, { url: ref.url, project: PROJECT });
  const offLine = (await h.cli(['index', stoppedOff.state.captureId], { url: ref.url })).split('\n')[0];
  t.check(
    "its policy says credentials were not masked",
    harOff.log._capture?.policy?.maskCredentials === false &&
      !('maskRules' in harOff.log._capture.policy) &&
      offLine === 'policy: Network only · bodies text ≤2M · credentials not masked · cookies kept',
    `${offLine}; ${JSON.stringify(harOff.log._capture?.policy)}`,
  );
  const findOff = (pred) => harOff.log.entries.find(pred);
  const jsonOff = findOff((e) => e.request.url.endsWith('/api/sink?kind=json-off'));
  const jqOff = findOff((e) => e.request.url.endsWith('/api/sink?kind=jq-off'));
  const blobOff = findOff((e) => e.request.url.endsWith('/api/sink?kind=blob-off'));
  const plainOff = findOff((e) => e.request.url.endsWith('/api/sink?kind=plain-off'));
  const gqlOff = findOff((e) => e.request.url.endsWith('/api/sink?kind=gql-off'));
  const xmlOff = findOff((e) => e.request.url.endsWith('/api/sink?kind=xml-off'));
  const verifyOff = findOff((e) => e.request.url.includes('kind=verify-off'));
  const basicOff = findOff((e) => e.request.url.endsWith('/api/sink?kind=basic-off'));
  const socketOff = joinChannel(harOff.log.entries.filter((e) => e._resourceType === 'WebSocket' && e.request.url.includes(off.wsToken)));
  const docOff = findOff((e) => e.request.url.startsWith(`${origin}/welcome?`));
  t.check(
    'with Mask credentials off, the values are recorded as they were sent',
    jsonOff?.request.postData.text === off.jsonBody &&
      jqOff?.request.postData.text === off.jqBody &&
      blobOff?.request.postData.text === rowOf(site, (r) => r.path === '/api/sink?kind=blob-off')?.body &&
      blobOff.request.postData.text.includes(off.blobJson) &&
      plainOff?.request.postData.text === off.plainBody &&
      gqlOff?.request.postData.text === off.gqlBody &&
      xmlOff?.request.postData.text === off.xmlBody &&
      verifyOff?.request.url === `${origin}/api/sink?${off.verifyQuery}` &&
      header(basicOff, 'authorization') === off.basic &&
      socketOff?._webSocketMessages?.find((m) => m.type === 'send')?.data === off.wsFrame &&
      docOff?.request.url === `${origin}/welcome?user=ada&password=${off.getPassword}`,
    `json ${jsonOff?.request.postData.text}; verify ${verifyOff?.request.url}; basic ${header(basicOff, 'authorization')}`,
  );
  t.check('and no entry says anything was masked', harOff.log.entries.every((e) => !('_masked' in e)), `${harOff.log.entries.length} entries`);

  const after = await ext.storedText();
  const afterLeaks = secretsOf(on).filter((x) => after.includes(x));
  t.check("the first capture's secrets are still nowhere in the extension's storage", afterLeaks.length === 0, afterLeaks.join(', ') || 'none');
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
