// The fixture site on its own, without a browser: its endpoints answer as
// the scenarios expect, and its WebSocket server speaks RFC 6455 to a real
// client (Node's WebSocket) and to hand-written frames (fragmentation, ping,
// masking, the closing handshake), which no browser client sends on demand.
//
//   node test/site/server.test.mjs
//
// Runs first in `npm run test:browser`, so a broken fixture shows up as
// itself rather than as a recorder failure.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { connect, createServer as createTcpServer } from 'node:net';
import { adminCsrf, ARCHIVE_LEGACY_TEXT, archiveCookie, archiveScript, archiveStyle, BINARY_BODY, BINARY_FILE, bigJson, headerSecrets, HOSTS, PERSISTED_QUERY_HASH, PNG, randomJson, SHOP_ORDERS, shopCsrf, startSite, storageCookie, storageEncoded, storageFrameSecret, storageSecrets, TYPED } from './server.mjs';

/** Thrown by a check that could not run here. It is reported as skipped, neither ok nor FAIL. */
class Skipped extends Error {}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(`  ok   ${name}`);
  } catch (err) {
    if (err instanceof Skipped) {
      results.push(`  skip ${name}: ${err.message}`);
      return;
    }
    results.push(
      `  FAIL ${name}\n       ${String(err?.stack || err)
        .split('\n')
        .slice(0, 4)
        .join('\n       ')}`,
    );
    process.exitCode = 1;
  }
}

const site = await startSite();
// Node cannot resolve *.example.test, so requests go to 127.0.0.1 on each
// host's port; the site tells hosts apart by port, not by the Host header.
const local = (path, host = 'blog') => `http://127.0.0.1:${site.hosts[host].port}${path}`;

/** A WebSocket opened by Node's own client. Resolves once open. */
function openSocket(path, host = 'blog') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(local(path, host).replace(/^http/, 'ws'));
    ws.binaryType = 'arraybuffer';
    const messages = [];
    ws.onmessage = (e) => messages.push(e.data);
    ws.onopen = () => resolve({ ws, messages });
    ws.onerror = () => reject(new Error(`no socket on ${path}`));
  });
}
const until = async (fn, what, timeout = 5000) => {
  const deadline = Date.now() + timeout;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A plain TCP server listening on 127.0.0.1:`port`, or the error that stopped it. */
function listenOn(port) {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.once('error', reject);
    server.listen({ port, host: '127.0.0.1' }, () => resolve(server));
  });
}
const closeAll = (servers) => Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve()))));
/**
 * How many servers this process has listening. A closed server leaves the
 * active resources only when the event loop runs its close callbacks, after
 * the callback of server.close(); a timer waits for that.
 */
async function listening() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  return process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length;
}

/**
 * As many consecutive free ports as the site has hosts, each held by a plain
 * TCP server until the caller closes it: a port the system picks and the ones
 * after it, from another port when one of those is taken. Null when that
 * failed every time.
 */
async function holdConsecutivePorts(attempts = 20) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const held = [await listenOn(0)];
    const base = held[0].address().port;
    let free = base + HOSTS.length - 1 <= 65535;
    for (let i = 1; free && i < HOSTS.length; i++) {
      try {
        held.push(await listenOn(base + i));
      } catch (err) {
        if (err.code !== 'EADDRINUSE') {
          await closeAll(held);
          throw err;
        }
        free = false;
      }
    }
    if (free) return { base, held };
    await closeAll(held);
  }
  return null;
}

/** A raw TCP client that performs the handshake and then writes frames by hand. */
async function rawSocket(path) {
  const { port } = site.hosts.blog;
  const socket = connect({ host: '127.0.0.1', port });
  await new Promise((r) => socket.once('connect', r));
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: blog.example.test:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  let buffer = Buffer.alloc(0);
  const frames = [];
  let ended = false;
  let handshake = null;
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!handshake) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      handshake = buffer.subarray(0, end).toString('latin1');
      buffer = buffer.subarray(end + 4);
    }
    while (buffer.length >= 2) {
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) [length, offset] = [buffer.readUInt16BE(2), 4];
      else if (length === 127) [length, offset] = [Number(buffer.readBigUInt64BE(2)), 10];
      if (buffer.length < offset + length) break;
      frames.push({
        fin: (buffer[0] & 0x80) !== 0,
        opcode: buffer[0] & 0x0f,
        masked: (buffer[1] & 0x80) !== 0,
        payload: buffer.subarray(offset, offset + length),
      });
      buffer = buffer.subarray(offset + length);
    }
  });
  socket.on('close', () => (ended = true));
  await until(() => handshake, 'the handshake');
  /** One client frame, masked as RFC 6455 requires. */
  const frame = (opcode, payload, { fin = true } = {}) => {
    const data = Buffer.from(payload);
    const mask = randomBytes(4);
    const masked = Buffer.from(data.map((b, i) => b ^ mask[i & 3]));
    const head =
      data.length < 126
        ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | data.length])
        : Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126, data.length >> 8, data.length & 0xff]);
    socket.write(Buffer.concat([head, mask, masked]));
  };
  return { socket, frames, frame, handshake: () => handshake, ended: () => ended };
}

try {
  await check('every host listens on 127.0.0.1 and names itself', async () => {
    for (const host of HOSTS) {
      assert.match(site.origin(host), new RegExp(`^http://${host}\\.example\\.test:\\d+$`));
      const text = await (await fetch(local('/', host))).text();
      assert.ok(text.includes(`${host}.example.test`), `${host} index page`);
    }
  });

  await check('pages declare an empty favicon, so Chrome requests none', async () => {
    for (const path of ['/blank', '/fetch-page?token=t', '/child?token=t', '/heavy-page?token=t', '/server-frame?port=8787', '/entry-facts?token=t', '/facts-frame?token=t', '/facts-next?token=t']) {
      const text = await (await fetch(local(path))).text();
      assert.ok(text.includes('<link rel="icon" href="data:,">'), path);
    }
  });

  await check('query parameters that a page embeds are refused unless plain', async () => {
    const res = await fetch(local(`/fetch-page?token=${encodeURIComponent("'</script>")}`));
    assert.equal(res.status, 400);
  });

  await check('/api/items.json, /api/echo, /json and /random', async () => {
    assert.equal((await (await fetch(local('/api/items.json?token=abc'))).json()).token, 'abc');
    const echo = await (await fetch(local('/api/echo'), { method: 'PUT', body: '{"a":1}' })).json();
    assert.deepEqual(echo, { method: 'PUT', received: { a: 1 } });
    assert.equal(await (await fetch(local('/json?bytes=5000&token=t'))).text(), bigJson(5000, 't'));
    const random = await (await fetch(local('/random?bytes=3000&token=r'))).text();
    assert.equal(random.length, 3000);
    assert.equal(random, randomJson(3000, 'r'), 'the same token gives the same body');
    assert.notEqual(random, randomJson(3000, 's'));
  });

  await check('/binary and /image.png are binary', async () => {
    const res = await fetch(local('/binary?bytes=4096&seed=x'));
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.length, 4096);
    assert.deepEqual(bytes, Buffer.from(await (await fetch(local('/binary?bytes=4096&seed=x'))).arrayBuffer()));
    const png = Buffer.from(await (await fetch(local('/image.png'))).arrayBuffer());
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
  });

  await check('/bodies-mix fetches a body of each kind, of the sizes asked for', async () => {
    const page = await (await fetch(local('/bodies-mix?token=bm&text=2500000&binary=4096'))).text();
    assert.ok(page.includes("fetch('/random?bytes=2500000&token=bm-text')"), 'the text body');
    assert.ok(page.includes("fetch('/binary?bytes=4096&seed=bm-binary')"), 'the binary body');
    assert.ok(page.includes("fetch('/image.png?token=bm')") && page.includes("fetch('/api/items.json?token=bm-small')"), 'the image and the small JSON');
    assert.equal((await fetch(local('/bodies-mix?text=many'))).status, 400);
  });

  await check('/blobs-page fetches the bodies a server with blobs keeps as blobs, of the sizes asked for', async () => {
    const page = await (await fetch(local('/blobs-page?token=bp&text=70000&binary=80000&post=90000&frame=100000'))).text();
    assert.ok(page.includes("fetch('/random?bytes=70000&token=' + T + '-text')"), 'the text body');
    assert.ok(page.includes("fetch('/random?bytes=70000&token=' + T + '-text&again=1')"), 'the same body again');
    assert.ok(page.includes("fetch('/binary?bytes=80000&seed=' + T + '-binary')"), 'the binary body');
    assert.ok(page.includes("'p'.repeat(90000 - T.length - 1)") && page.includes("'w'.repeat(100000 - T.length - 1)"), 'the POST and the frame');
    // The same token gives the same bytes, whatever else the URL says.
    const one = await (await fetch(local('/random?bytes=70000&token=bp-text'))).text();
    const two = await (await fetch(local('/random?bytes=70000&token=bp-text&again=1'))).text();
    assert.equal(one, two);
    assert.equal(Buffer.byteLength(one), 70000);
    assert.equal((await fetch(local('/blobs-page?text=many'))).status, 400);
  });

  await check('/redirect follows its hops, also to another host', async () => {
    let res = await fetch(local('/redirect?hops=3&status=301&to=/api/items.json?token=r'), { redirect: 'manual' });
    assert.equal(res.status, 301);
    assert.match(res.headers.get('location'), /^\/redirect\?.*hops=2/);
    res = await fetch(local('/redirect?hops=1&host=cdn&to=/image.png'), { redirect: 'manual' });
    assert.equal(res.headers.get('location'), `${site.origin('cdn')}/image.png`);
    assert.equal((await fetch(local('/redirect?to=//elsewhere'), { redirect: 'manual' })).status, 400);
  });

  await check('/server-frame embeds a server on 127.0.0.1; /api/secret-echo keeps the secret to headers', async () => {
    const page = await (await fetch(local('/server-frame?port=8787'))).text();
    assert.ok(page.includes('src="http://127.0.0.1:8787/captures"'), 'the frame');
    const root = await (await fetch(local('/server-frame?port=8787&frame=root'))).text();
    assert.ok(root.includes('src="http://127.0.0.1:8787/"'), "the frame of the server's root");
    assert.equal((await fetch(local('/server-frame'))).status, 400, 'a port is required');
    assert.equal((await fetch(local('/server-frame?port=8787&frame=api'))).status, 400, 'a frame it does not know');
    const headers = { 'x-netcapture-secret': 'secret-1', 'x-netcapture-secret-previous': 'secret-0' };
    const res = await fetch(local('/api/secret-echo'), { headers });
    assert.equal(res.headers.get('x-netcapture-secret'), 'secret-1');
    assert.equal(res.headers.get('x-netcapture-secret-echo'), 'secret-1');
    const text = await res.text();
    assert.ok(!text.includes('secret-1') && !text.includes('secret-0'), 'no secret in the body');
    assert.deepEqual(JSON.parse(text).received, ['x-netcapture-secret', 'x-netcapture-secret-previous']);
  });

  await check('/graphql answers each operation, a batch, and a persisted query over GET', async () => {
    const post = (body) => fetch(local('/graphql'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.deepEqual(await (await post({ operationName: 'SearchPosts', query: 'query SearchPosts { a }' })).json(), { data: { operation: 'SearchPosts' } });
    assert.deepEqual(await (await post({ query: 'query PostsPage { a }' })).json(), { data: { operation: 'PostsPage' } });
    assert.deepEqual(
      await (await post([{ operationName: 'A', query: 'query A { a }' }, { query: 'query B { b }' }])).json(),
      [{ data: { operation: 'A' } }, { data: { operation: 'B' } }],
    );
    const extensions = encodeURIComponent(JSON.stringify({ persistedQuery: { version: 1, sha256Hash: PERSISTED_QUERY_HASH } }));
    assert.deepEqual(await (await fetch(local(`/graphql?extensions=${extensions}`))).json(), { data: { persisted: PERSISTED_QUERY_HASH } });
    assert.equal((await fetch(local('/graphql'), { method: 'POST', body: '{' })).status, 400);
  });

  await check('/rpc answers JSON-RPC calls and batches, and not notifications', async () => {
    const post = (body) => fetch(local('/rpc'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.deepEqual(await (await post({ jsonrpc: '2.0', method: 'cart.update', id: 1 })).json(), { jsonrpc: '2.0', id: 1, result: { method: 'cart.update' } });
    assert.deepEqual(
      (await (await post([{ jsonrpc: '2.0', method: 'cart.get', id: 1 }, { jsonrpc: '2.0', method: 'log.write' }, { jsonrpc: '2.0', method: 'user.get', id: 2 }])).json()).map((a) => a.result.method),
      ['cart.get', 'user.get'],
    );
    assert.equal((await post({ jsonrpc: '2.0', method: 'log.write' })).status, 204);
  });

  await check('/entry-facts frames the site on its address, and links the page its speculation rules prerender', async () => {
    const page = await (await fetch(local('/entry-facts?token=ef'))).text();
    assert.ok(page.includes(`src="http://127.0.0.1:${site.hosts.blog.port}/facts-frame?token=ef"`), 'the frame, on the address of the host that served the page');
    assert.ok(page.includes('<script type="speculationrules">{"prerender":[{"source":"list","urls":["/facts-next?token=ef"]}]}</script>'), 'the rules');
    assert.ok(page.includes('href="/facts-next?token=ef"'), 'the link');
    assert.ok(page.includes(PERSISTED_QUERY_HASH) && page.includes(BINARY_BODY.join(', ')) && page.includes(BINARY_FILE.join(', ')), 'the bodies it sends');
    const app = await (await fetch(local('/entry-facts?token=ef', 'app'))).text();
    assert.ok(app.includes(`src="http://127.0.0.1:${site.hosts.app.port}/facts-frame?token=ef"`), 'per host');
  });

  await check('/facts-worker.js, /facts-frame and /facts-next fetch with the token; /form-sink reports what it got', async () => {
    const worker = await fetch(local('/facts-worker.js?token=ef'));
    assert.match(worker.headers.get('content-type'), /^text\/javascript/);
    assert.ok((await worker.text()).includes("fetch('/api/items.json?token=ef' + e.data + '-worker')"));
    assert.ok((await (await fetch(local('/facts-frame?token=ef'))).text()).includes("fetch('/api/items.json?token=ef' + e.data.fetch + '-frame')"));
    const next = await (await fetch(local('/facts-next?token=ef'))).text();
    assert.ok(next.includes("'/api/items.json?token=ef-next-'") && next.includes("'/api/items.json?token=ef-next-shown'"));
    const sink = await (await fetch(local('/form-sink?token=ef'), { method: 'POST', body: '_method=PATCH' })).text();
    assert.ok(sink.includes('<p>POST 13 bytes</p>') && sink.includes('<link rel="icon" href="data:,">'), sink);
  });

  await check('/login holds no credential; its POST, /api/sink and /welcome keep what they got and echo none of it', async () => {
    const page = await (await fetch(local('/login?token=lg'))).text();
    assert.ok(page.includes('name="csrf" value="csrf-lg"') && page.includes('type="password" name="password"'), page);
    const body = 'csrf=csrf-lg&user=ada&password=pw-site-check';
    const signedIn = await (await fetch(local('/login'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })).text();
    assert.ok(!signedIn.includes('pw-site-check'), signedIn);
    assert.equal(site.requests.findLast((r) => r.path === '/login' && r.method === 'POST').body, body);
    const json = '{"password":"pw-site-check","n":12345678901234567890,"a":1.50}';
    const sink = await (await fetch(local('/api/sink?kind=check&otp=1'), { method: 'POST', body: json })).text();
    assert.equal(sink, '{"ok":true}');
    assert.equal(site.requests.findLast((r) => r.path === '/api/sink?kind=check&otp=1').body, json);
    const welcome = await (await fetch(local('/welcome?user=ada&password=pw-site-check'))).text();
    assert.ok(!welcome.includes('pw-site-check') && welcome.includes('src="/image.png"') && welcome.includes("fetch('/api/items.json?token=welcome')"), welcome);
    assert.ok(welcome.includes('<form id="again" aria-label="Resend"><button id="again-button">'), welcome);
  });

  await check('/xml-login holds no credential, and sends the password it is given as XML in each way a page writes one', async () => {
    const page = await (await fetch(local('/xml-login?token=xl'))).text();
    assert.ok(page.includes('<title>XML login xl</title>') && page.includes('type="password" id="pw" name="pw"'), page);
    for (const part of [
      "add('k').append(pw);",
      "add('v').setAttribute('k', pw);",
      "'<d>' + references(10) + '</d><h>' + references(16) + '</h><c>' + cdata(pw) + '</c><s>' + cdata(pw.slice(0, 4)) + text(pw.slice(4)) + '</s>'",
      "s.replaceAll(']]>', ']]]]><![CDATA[>')",
      "new XMLSerializer().serializeToString(doc)",
      "fetch('/api/sink?kind=xml-login-xl', { method: 'POST', headers: { 'content-type': 'application/xml' }, body })",
      "body.replace('<u>', '<pad>' + 'x'.repeat(1000001) + '</pad><u>')",
      "fetch('/api/sink?kind=xml-big-xl', { method: 'POST', headers: { 'content-type': 'application/xml' }, body: big })",
      "form.append('user', new Blob([JSON.stringify({ u: $('user').value, k: pw })], { type: 'application/json' }));",
      "fetch('/api/sink?kind=xml-blob-xl', { method: 'POST', body: form })",
    ]) {
      assert.ok(page.includes(part), part);
    }
    // The script parses: its one string with a line feed is written as an escape.
    const script = page.slice(page.indexOf('<script>') + 8, page.indexOf('</script>'));
    assert.doesNotThrow(() => new Function(script));
  });

  await check('/legacy-login is an ASCII page in windows-1252 whose three forms post the typed password into frames; /legacy-sink keeps the bytes it got', async () => {
    const res = await fetch(local('/legacy-login?token=lg'));
    const page = await res.text();
    assert.equal(res.headers.get('content-type'), 'text/html; charset=windows-1252');
    assert.ok(/^[\x00-\x7f]*$/.test(page) && page.includes('<meta charset="windows-1252">') && !page.includes('utf-8'), page);
    for (const [id, enctype] of [['url', 'application/x-www-form-urlencoded'], ['plain', 'text/plain'], ['multi', 'multipart/form-data']]) {
      assert.ok(page.includes(`<form id="${id}" method="post" action="/legacy-sink?kind=legacy-${id}-lg" enctype="${enctype}" target="frame-${id}">`), id);
      assert.ok(page.includes(`<iframe name="frame-${id}" title="${id}"></iframe>`), id);
    }
    assert.ok(page.includes('name="password" value="gr&uuml;n-hpwlg"') && page.includes("$(id).elements.k.value = $('pw').value;") && page.includes('$(id).submit();'), page);
    const bytes = Buffer.from('k=gr\xfcn\r\n', 'latin1');
    const signed = await (await fetch(local('/legacy-sink?kind=check'), { method: 'POST', headers: { 'content-type': 'text/plain' }, body: bytes })).text();
    assert.ok(!signed.includes('gr'), signed);
    assert.equal(site.requests.findLast((r) => r.path === '/legacy-sink?kind=check').body, 'k=gr\xfcn\r\n');
  });

  await check('/activity has its title, a link, a form and buttons; its POST redirects to /activity-next; all may be cached', async () => {
    const res = await fetch(local('/activity?token=ac'));
    const page = await res.text();
    assert.equal(res.headers.get('cache-control'), 'private, max-age=0');
    assert.ok(page.includes('<title>Activity ac</title>') && page.includes('href="/activity-next?token=ac"'), page);
    assert.ok(page.includes('action="/activity-post?token=ac"') && page.includes("history.pushState({}, '', '/activity/route?token=ac')"), page);
    for (const id of ['push', 'hash', 'alert', 'confirm', 'prompt', 'password', 'open']) assert.ok(page.includes(`id="${id}"`), id);
    const posted = await fetch(local('/activity-post?token=ac'), { method: 'POST', body: 'q=ac', redirect: 'manual' });
    assert.equal(posted.status, 302);
    assert.equal(posted.headers.get('location'), '/activity-next?token=ac&posted=1');
    assert.ok((await (await fetch(local('/activity-next?token=ac'))).text()).includes('<title>Next ac</title>'));
    assert.ok((await (await fetch(local('/activity-popup?token=ac'))).text()).includes('<title>Popup ac</title>'));
    assert.ok((await (await fetch(local('/activity/route?token=ac'))).text()).includes('<title>Activity ac</title>'));
  });

  await check('/activity-ahead links to /activity-next and asks Chrome to prerender it', async () => {
    const page = await (await fetch(local('/activity-ahead?token=ac'))).text();
    assert.ok(page.includes('<title>Ahead ac</title>') && page.includes('href="/activity-next?token=ac&amp;ahead=1"'), page);
    const rules = JSON.parse(/<script type="speculationrules">([^<]*)<\/script>/.exec(page)[1]);
    assert.deepEqual(rules, { prerender: [{ source: 'list', urls: ['/activity-next?token=ac&ahead=1'] }] });
  });

  await check("/agent has a control for each part of a descriptor, and frames of pay.example.test and of the site's address, two in an element never described, and one with frames not of the web", async () => {
    const page = await (await fetch(local('/agent?token=ag'))).text();
    assert.ok(page.includes('<title>Agent ag</title>'), page);
    for (const part of ['id="save" data-testid="save-post"', 'aria-label="Close dialog"', 'value="Publish"', 'name="_method" value="patch"', 'type="password"', 'id="remember-text"', 'contenteditable="true"', 'class="private"', 'data-account="12"', 'aria-labelledby="acct"', 'id="acct-details"', "attachShadow({ mode })", 'aria-label="Posts"', 'id="scroller"', 'id="note-link"', '<form-widget id="shadow-form"', "shadow('scroll-widget', 'closed'", 'id="mention" contenteditable="false"', 'aria-labelledby="lab"', 'role="combobox"']) {
      assert.ok(page.includes(part), part);
    }
    assert.ok(page.includes(`src="http://pay.example.test:${site.hosts.pay.port}/agent-frame?token=ag"`), page);
    assert.ok(page.includes(`src="http://127.0.0.1:${site.hosts.blog.port}/agent-frame?token=ag-other"`), page);
    assert.ok(page.includes('<div class="private"><iframe id="hidden" src="/agent-frame?token=ag-hidden"'), page);
    assert.ok(page.includes(`src="http://app.example.test:${site.hosts.app.port}/agent-frame?token=ag-cross"`), page);
    assert.ok(page.includes(`src="http://cdn.example.test:${site.hosts.cdn.port}/agent-excluded?token=ag"`), page);
    const excluded = await (await fetch(local('/agent-excluded?token=ag', 'cdn'))).text();
    assert.ok(excluded.includes('srcdoc="<button id=&quot;inner&quot;>Inner ag</button>"') && excluded.includes('src="data:text/html,'), excluded);
    const frame = await (await fetch(local('/agent-frame?token=ag', 'pay'))).text();
    assert.ok(frame.includes('<title>Pay ag</title>') && frame.includes('id="pay-button"') && frame.includes('class="private"') && frame.includes('autocomplete="cc-number"'), frame);
  });

  await check('/agent-base has a <base> elsewhere, a form with no action and a button with an empty formaction', async () => {
    const page = await (await fetch(local('/agent-base?token=ab'))).text();
    assert.ok(page.includes('<title>Base ab</title>') && page.includes('<base href="/elsewhere/">'), page);
    assert.ok(page.includes('<form id="plain" method="post" aria-label="No action">') && page.includes('formaction=""'), page);
  });

  await check('/inputs names its fields in every way, has split card boxes, a custom combobox, an editor, a file input, drag targets, a field filled by script, and a card frame of pay.example.test', async () => {
    const page = await (await fetch(local('/inputs?token=in'))).text();
    assert.ok(page.includes('<title>Inputs in</title>'), page);
    for (const part of [
      '<label for="title">Title</label> <input id="title"',
      '<label>Summary <textarea',
      'aria-label="Tags"',
      'aria-labelledby="slug-label"',
      'placeholder="Author"',
      'title="Time zone"',
      '<select id="status"',
      'type="checkbox" id="featured"',
      'type="radio" id="vis-private"',
      '<form id="chat" aria-label="Chat"><input id="say" name="say"',
      'type="range" id="volume" name="volume" aria-label="Volume"',
      "attachShadow({ mode: 'open' })",
      "attachShadow({ mode: 'closed' })",
      'type="file" id="attach" name="attach"',
      'type="file" id="cover"',
      'id="body" contenteditable="true"',
      'role="combobox" aria-label="Category" aria-controls="category-list"',
      'role="option" id="opt-travel" data-value="cat-travel"',
      'role="combobox" aria-label="Memorable word" aria-controls="word-list"',
      'data-value="acct-1">Checking <span class="private">acct-in</span>',
      '<div class="private"><ul id="payee-list" role="listbox" hidden>',
      'aria-label="Message" style="min-height:24px;border:1px solid #888">Hi <span class="private">acct-in</span></div>',
      '>tulip-in</li>',
      '<p class="private"><input id="iban"',
      '<textarea id="letter" name="letter" aria-label="Letter"',
      '<input id="memo" name="memo" aria-label="Memo">',
      'autocomplete="billing cc-number"',
      'autocomplete="section-a cc-csc"',
      'name="passwordConfirm"',
      'name="orderId"',
      'type="password" id="f7" name="k2" aria-label="Key"',
      'name="userPin"',
      '<label for="answer">Security answer</label>',
      'id="g4" name="g4" maxlength="4"',
      '<input id="h1" name="h1" maxlength="4" inputmode="numeric" size="4">',
      'autocomplete="cc-csc"',
      'type="password" id="af-pw" name="k"',
      "'af-pw', 'filled-in'",
      'window.fillAccount = fill;',
      '<input type="password" id="loose-pw" aria-label="Passphrase"> <button type="button" id="loose-go">Go</button>',
      "$(box).setAttribute('aria-activedescendant', next.id);",
      "postJson('/api/echo?kind=login-echo', { p: $('f7').value })",
      'id="card-a" draggable="true"',
      'id="sorter"',
      'id="dropzone"',
      'type="file" id="upload" name="upload"',
      "$('upload-own').addEventListener('drop'",
    ]) {
      assert.ok(page.includes(part), part);
    }
    assert.ok(page.includes(`src="http://pay.example.test:${site.hosts.pay.port}/inputs-pay?token=in"`), page);
    const frame = await (await fetch(local('/inputs-pay?token=in', 'pay'))).text();
    assert.ok(['autocomplete="cc-number"', 'autocomplete="cc-exp"', 'autocomplete="cc-csc"', 'id="frame-pay"'].every((part) => frame.includes(part)), frame);
    const otp = await (await fetch(local('/inputs-otp?token=in'))).text();
    assert.equal(otp.match(/maxlength="1" inputmode="numeric"/g)?.length, 6);
    assert.ok(otp.includes('action="/verified"') && otp.includes("'x-verify': code"), otp);
    const verified = await fetch(local('/verified?c=482913'), { redirect: 'manual' });
    assert.deepEqual([verified.status, verified.headers.get('location')], [302, '/welcome?c=482913']);
    const auto = await (await fetch(local('/otp-auto?token=in'))).text();
    assert.equal(auto.match(/maxlength="1" inputmode="numeric"/g)?.length, 6);
    assert.ok(auto.includes("'/ws?quiet=1&token=in-otp'") && auto.includes("'/api/sink?kind=otp-auto&how=' + how") && auto.includes("addEventListener('paste'"), auto);
    const lookup = await (await fetch(local('/api/lookup?q=Spr'))).json();
    assert.deepEqual(lookup, { names: ['spring update'] });
  });

  await check('/links sends what is typed as a JSON PATCH, a urlencoded POST, a typeahead GET, a multipart upload, a WebSocket frame, a GraphQL mutation and a JSON sign-in', async () => {
    const page = await (await fetch(local('/links?token=ln'))).text();
    assert.ok(page.includes('<title>Links ln</title>'), page);
    for (const part of [
      '<label for="title">Title</label> <input id="title" name="post[title]">',
      '<select id="status" name="post[status]" aria-label="Status">',
      'type="checkbox" id="featured" name="post[featured]"',
      "fetch('/api/sink?kind=links-patch', { method: 'PATCH', headers: json, body: JSON.stringify({ post: { title: $('title').value, status: $('status').value, featured: $('featured').checked } }) })",
      '<textarea id="comment-body" name="comment[body]"',
      "fetch('/api/sink?kind=links-comment', { method: 'POST', body: new URLSearchParams(new FormData($('comment'))) })",
      'type="search" id="q" name="q" aria-label="Search posts"',
      "fetch('/api/lookup?q=' + encodeURIComponent(q))",
      "if ($('q').value.length === 3) ask($('q').value.toLowerCase());",
      "fetch('/api/sink?kind=links-autosave', { method: 'PUT', headers: json, body: draft })",
      "$('title').addEventListener('input', () => {",
      'autosave = setTimeout(() => {',
      '}, 400);',
      '<input id="caption" name="caption">',
      'type="file" id="cover" name="cover"',
      "fetch('/api/sink?kind=links-upload', { method: 'POST', body: new FormData($('upload')) })",
      "new WebSocket('ws://' + location.host + '/ws?token=ln-links')",
      "ws.send(JSON.stringify({ type: 'say', text }))",
      "$('say').addEventListener('focus', socket);",
      "variables: { name: $('tag-name').value }",
      'type="password" id="pw" name="pw" aria-label="Password"',
      "JSON.stringify({ u: $('user').value, k: $('pw').value })",
    ]) {
      assert.ok(page.includes(part), part);
    }
  });

  await check('/hostile writes HTML, a script and terminal escapes where a recording reads them: its title, a heading, a button, a field, a typed value and a frame', async () => {
    const page = await (await fetch(local('/hostile?token=hx'))).text();
    for (const part of [
      "<title>&lt;/title&gt;&lt;img src=x onerror=&quot;window.__pwned='title'&quot;&gt; &#27;[2J&#27;[31mHostile hx &#x202E;evil</title>",
      "<h1>&lt;img src=x onerror=&quot;window.__pwned='h1'&quot;&gt; &#27;[31mHeading &#x202E;txet</h1>",
      `<button id="go" type="button" aria-label="&lt;script&gt;window.__pwned='button'&lt;/script&gt; &#27;[31mGo &#x202E;now">Go</button>`,
      '<label for="note">&lt;i&gt;Note&lt;/i&gt;</label>',
      `<input id="note" name="note&quot;&gt;&lt;svg onload=x&gt;" autocomplete="off">`,
      '<button id="live" type="button">Live</button>',
      "postJson('/graphql?token=hx', { operationName: 'SearchPosts', query: 'query SearchPosts { posts { id } }' })",
      "fetch('/api/items.json?token=hx&q=' + encodeURIComponent('<script>alert(1)</' + 'script>'))",
      "fetch('/api/sink?kind=hostile-note', { method: 'PUT'",
      "new WebSocket('ws://' + location.host + '/ws?token=hx-live')",
      `ws.send('<img src=x onerror="window.__pwned=\\'frame\\'"> \\u001b[31m \\u202eemarf');`,
      'window.closeLive = () => ws.close(1000, \'done\');',
    ]) {
      assert.ok(page.includes(part), part);
    }
    // One script, which no string it holds ends early.
    assert.equal(page.split('</script>').length, 2, 'one </script>');
    assert.equal((await fetch(local(`/hostile?token=${encodeURIComponent('<b>')}`))).status, 400);
  });

  await check('/timeline links to its edit page, which loads its assets, polls, autosaves, searches and is saved with a redirect to the post, which opens a socket as it loads and changes its route', async () => {
    const list = await (await fetch(local('/timeline?token=tl'))).text();
    assert.ok(list.includes('<a id="edit" href="/timeline/edit?token=tl">Edit</a>'), list);
    const edit = await (await fetch(local('/timeline/edit?token=tl'))).text();
    for (const part of [
      '<title>Edit post tl</title>',
      '<link rel="stylesheet" href="/timeline/app.css?token=tl">',
      '<img src="/image.png?token=tl-logo"',
      '<script src="/timeline/app.js?token=tl"></script>',
      '<form id="post" method="POST" action="/timeline/save?token=tl" aria-label="Edit post">',
      "fetch('/api/items.json?token=tl-revisions')",
      "fetch('/api/notifications?token=tl&since=' + polls)",
      "postJson('/graphql?token=tl', { operationName: 'Unread', query: 'query Unread { unread }' })",
      'setTimeout(poll, 700);',
      "fetch('/api/sink?kind=timeline-autosave', { method: 'PUT'",
      "postJson('/graphql?token=tl', { operationName: 'SearchPosts', query: 'query SearchPosts { posts { id } }' })",
      "$('odd').setAttribute('aria-label', 'Delete \\u202epost \\u001b[31mnow');",
    ]) {
      assert.ok(edit.includes(part), part);
    }
    const css = await fetch(local('/timeline/app.css?token=tl'));
    assert.match(css.headers.get('content-type'), /^text\/css/);
    assert.ok(!(await css.text()).includes('url('), 'the stylesheet asks for nothing more');
    const js = await fetch(local('/timeline/app.js?token=tl'));
    assert.equal(js.headers.get('content-type'), 'application/javascript');
    assert.equal(await js.text(), "document.body.dataset.app = 'loaded';\n");
    assert.deepEqual(await (await fetch(local('/api/notifications?token=tl&since=3'))).json(), { items: [] });
    const saved = await fetch(local('/timeline/save?token=tl'), { method: 'POST', body: new URLSearchParams({ title: 'x' }), redirect: 'manual' });
    assert.equal(saved.status, 302);
    assert.equal(saved.headers.get('location'), '/timeline/post?token=tl');
    assert.equal(site.requests.findLast((r) => r.path.startsWith('/timeline/save')).body, 'title=x');
    const post = await (await fetch(local('/timeline/post?token=tl'))).text();
    for (const part of [
      '<title>Post "42" tl</title>',
      '<button id="live" type="button">Live</button>',
      "new WebSocket('ws://' + location.host + '/ws?token=tl-presence')",
      "presence.onopen = () => presence.send('here');",
      "history.pushState({}, '', '/timeline/post/comments?token=tl');",
      "fetch('/api/items.json?token=tl-comments')",
      "new WebSocket('ws://' + location.host + '/ws?token=tl-live')",
      "ws.send(JSON.stringify({ type: 'subscribe', channel: 'posts' }))",
      "fetch('/api/items.json?token=tl-more')",
      "addEventListener('scrollend'",
    ]) {
      assert.ok(post.includes(part), part);
    }
    const other = await (await fetch(local('/timeline/other?token=tl'))).text();
    assert.ok(other.includes("fetch('/api/items.json?token=tl-other&n=' + n)") && other.includes('setTimeout(tick, 1000);'), other);
  });

  await check('/shop carries a CSRF token, which its API takes back in X-CSRF-Token: the cart, the orders and one by id, a new order numbered from 2001, a 404, a customer saved or refused (422), a lookup by email; its order page, sign-in form and redirect; a beacon collector on the cdn host; a socket that pushes two events once subscribed', async () => {
    const page = await (await fetch(local('/shop?token=sh'))).text();
    for (const part of [
      '<title>Shop sh</title><meta name="csrf-token" content="csrf-sh-7f3a9c2e"></head>',
      '<link rel="stylesheet" href="/shop/shop.css?v=1">',
      `<img src="${site.origin('cdn')}/shop/logo.png?v=1"`,
      '<script src="/shop/shop.js?v=1"></script>',
      "await api('/shop/api/orders/' + orders.items[0].id);",
      "navigator.sendBeacon('" + site.origin('cdn') + "/v2/collect?token=sh'",
      "new WebSocket('ws://' + location.host + '/ws?quiet=1&feed=shop&token=sh-shop')",
      "new EventSource('/sse?n=3&interval=30&token=sh-shop')",
      "fetch('/api/lookup?q=' + encodeURIComponent($('q').value))",
      "await api('/shop/api/orders/' + made.order.id);",
      '<a id="open" href="/shop/orders/1001?token=sh">',
    ]) {
      assert.ok(page.includes(part), part);
    }
    assert.equal(shopCsrf('sh'), 'csrf-sh-7f3a9c2e');
    const json = async (path, init = {}) => {
      const res = await fetch(local(path), init);
      return { status: res.status, type: res.headers.get('content-type'), body: await res.json() };
    };
    const csrf = { 'x-csrf-token': shopCsrf('sh'), 'content-type': 'application/json' };
    assert.deepEqual(await json('/shop/api/cart'), { status: 200, type: 'application/json', body: { cart: { id: 5001, total: 12.5, lines: [{ sku: 'tea-01', qty: 2 }] } } });
    assert.deepEqual((await json('/shop/api/orders')).body, { items: SHOP_ORDERS });
    assert.deepEqual((await json('/shop/api/orders/1002')).body, { order: { id: 1002, status: 'shipped', lines: [{ sku: 'tea-01', qty: 2 }], coupon: { code: 'SPRING' } } });
    assert.deepEqual(await json('/shop/api/orders/999999'), { status: 404, type: 'application/json', body: { error: 'not found' } });
    assert.equal((await json('/shop/api/orders', { method: 'POST', body: '{}' })).status, 403, 'a write without the token is refused');
    const made = await json('/shop/api/orders', { method: 'POST', headers: csrf, body: JSON.stringify({ sku: 'tea-01', qty: 2 }) });
    assert.equal(made.status, 201);
    assert.ok(made.body.order.id >= 2001, JSON.stringify(made.body));
    assert.equal((await json(`/shop/api/orders/${made.body.order.id}`)).body.order.status, 'new');
    assert.deepEqual(await json('/shop/api/cart/customer', { method: 'PATCH', headers: csrf, body: JSON.stringify({ email: 'ada@example.com' }) }), { status: 200, type: 'application/json', body: { ok: true, customer: { email: 'ada@example.com' } } });
    assert.equal((await json('/shop/api/cart/customer', { method: 'PATCH', headers: csrf, body: JSON.stringify({ email: '' }) })).status, 422);
    assert.deepEqual((await json('/shop/api/customers/lookup?email=ada%40example.com')).body, { customer: { id: 7001, email: 'ada@example.com', name: 'Ada' } });
    const order = await (await fetch(local('/shop/orders/1002?token=sh'))).text();
    assert.ok(order.includes('<title>Order 1002 – Shop</title><meta name="csrf-token" content="csrf-sh-7f3a9c2e">') && order.includes("fetch('/shop/api/orders/1002'"), order);
    const form = await (await fetch(local('/shop/sign-in?token=sh'))).text();
    assert.ok(form.includes('<input type="hidden" name="_csrf" value="csrf-sh-7f3a9c2e">') && form.includes('<input id="password" name="password" type="password"'), form);
    const signed = await fetch(local('/shop/sign-in?token=sh'), { method: 'POST', body: new URLSearchParams({ email: 'ada@example.com', password: 'x' }), redirect: 'manual' });
    assert.equal(signed.status, 302);
    assert.equal(signed.headers.get('location'), '/shop?token=sh&signed=1');
    assert.equal((await fetch(local('/shop/shop.css'))).headers.get('content-type'), 'text/css');
    assert.equal((await fetch(local('/shop/logo.png', 'cdn'))).headers.get('content-type'), 'image/png');
    const beacon = await fetch(local('/v2/collect?token=sh', 'cdn'), { method: 'POST', body: '{"event":"view"}' });
    assert.equal(beacon.status, 204);
    const { ws, messages } = await openSocket('/ws?quiet=1&feed=shop&token=sh-shop');
    ws.send(JSON.stringify({ type: 'subscribe', channel: 'cart' }));
    await until(() => messages.length === 2, 'two pushed events');
    assert.deepEqual(messages.map((m) => JSON.parse(m).event), ['cart.updated', 'order.status']);
    ws.close();
  });

  await check('/archive: a stylesheet revalidated by its ETag, a gzip-compressed script, a text in windows-1252, an image behind a redirect, a session cookie, an API that takes any method and answers a preflight from the blog host, a beacon, a sign-in answered with a page, and the request that ends a visit', async () => {
    const page = await (await fetch(local('/archive?token=ar&visit=2'))).text();
    for (const part of [
      '<title>Archive ar</title>',
      '<link rel="stylesheet" href="/archive/style.css?token=ar">',
      '<img id="logo" src="/redirect?to=/archive/logo.png"',
      '<img src="data:image/gif;base64,',
      '<form id="form" method="POST" action="/archive/sign-in?token=ar"',
      '<script src="/archive/app.js?token=ar"></script>',
      `fetch('${site.origin('app')}/archive/api?token=ar', { method: 'POST', headers: { 'content-type': 'application/json', 'x-archive': 'ar' }, body: '{"cross":2}' })`,
      "navigator.sendBeacon('/archive/beacon?token=ar', 'visit=2');",
      "await fetch('/archive/done?token=ar&visit=2')",
    ]) {
      assert.ok(page.includes(part), part);
    }
    const style = await fetch(local('/archive/style.css?token=ar'));
    assert.equal(await style.text(), archiveStyle('ar'));
    assert.equal(style.headers.get('cache-control'), 'no-cache');
    const again = await fetch(local('/archive/style.css?token=ar'), { headers: { 'if-none-match': style.headers.get('etag') } });
    assert.equal(again.status, 304);
    // fetch() decodes gzip itself; the header says it was sent compressed.
    const script = await fetch(local('/archive/app.js?token=ar'));
    assert.equal(script.headers.get('content-encoding'), 'gzip');
    assert.equal(await script.text(), archiveScript('ar'));
    const legacy = await fetch(local('/archive/legacy.txt'));
    assert.equal(legacy.headers.get('content-type'), 'text/plain; charset=windows-1252');
    assert.deepEqual(Buffer.from(await legacy.arrayBuffer()), Buffer.from(ARCHIVE_LEGACY_TEXT, 'latin1'));
    const hop = await fetch(local('/redirect?to=/archive/logo.png'), { redirect: 'manual' });
    assert.equal(hop.headers.get('location'), '/archive/logo.png');
    assert.deepEqual(Buffer.from(await (await fetch(local('/archive/logo.png'))).arrayBuffer()), PNG);
    assert.equal((await fetch(local('/archive/cookie?token=ar'))).headers.get('set-cookie'), `archive_session=${archiveCookie('ar')}; Path=/; HttpOnly`);
    const preflight = await fetch(local('/archive/api', 'app'), { method: 'OPTIONS', headers: { origin: site.origin('blog'), 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, x-archive' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), site.origin('blog'));
    assert.match(preflight.headers.get('access-control-allow-headers'), /x-archive/);
    assert.deepEqual(await (await fetch(local('/archive/api', 'app'), { method: 'PUT', body: 'a=1' })).json(), { ok: true, method: 'PUT' });
    assert.equal((await fetch(local('/archive/beacon'), { method: 'POST', body: 'visit=1' })).status, 204);
    const signed = await fetch(local('/archive/sign-in?token=ar'), { method: 'POST', body: new URLSearchParams({ user: 'ada', password: 'x' }) });
    assert.equal(signed.status, 200);
    assert.ok((await signed.text()).includes('<a id="back" href="/archive?token=ar&visit=2">'));
    assert.deepEqual(await (await fetch(local('/archive/done'))).json(), { ok: true });
  });

  await check('/admin/posts renders as many rows as asked for, /app builds as many cards, under a search field, and /app/views renders hash routes in a shadow root', async () => {
    const posts = await (await fetch(local('/admin/posts?token=ps&rows=7'))).text();
    assert.equal(posts.match(/<tr><td><input type="checkbox"/g)?.length, 7);
    assert.ok(posts.includes('data-testid="delete-6"') && !posts.includes('data-testid="delete-7"'));
    const app = await (await fetch(local('/app?token=ap&rows=9', 'app'))).text();
    assert.ok(app.includes('<title>App ap</title>') && app.includes('i < 9;') && app.includes("customElements.define('app-button'") && app.includes('<input type="search" id="filter"'), app);
    assert.equal((await fetch(local('/admin/posts?rows=0'))).status, 400);
    const views = await (await fetch(local('/app/views?token=av', 'app'))).text();
    assert.ok(views.includes('<title>Orders av</title>') && views.includes("addEventListener('hashchange', render)") && views.includes('id="modal" class="hidden"') && views.includes("attachShadow({ mode: 'open' })"), views);
  });

  await check('/admin is the blog admin\'s dashboard: its navigation, hash routes, clickable anchors a handler answers, authors, a link elsewhere, a mailto: and a button its script adds; a post\'s edit page POSTs a multipart form with _method=patch and a CSRF token, and is redirected to the dashboard', async () => {
    const dashboard = await (await fetch(local('/admin?token=ad'))).text();
    for (const part of [
      '<title>Dashboard – Blog admin</title>',
      '<a id="posts" href="/admin/posts?token=ad&amp;rows=3">Posts</a>',
      '<a href="/admin/settings?token=ad">Settings</a>',
      '<a href="/logout?token=ad">Log out</a>',
      '<a id="stats-link" href="#/stats">Stats</a> <a href="#/activity">Activity</a>',
      '<p id="tools"><a href="#" id="refresh">Refresh stats</a> <a href="#" id="bulk">Bulk edit</a></p>',
      '<a href="/admin/users/1?token=ad">Ada</a>',
      '<a href="https://help.example.com/blog-admin">Help</a>',
      '<a href="mailto:editor@example.com">',
      "fetch('/admin/api/stats?token=ad')",
      "exported.textContent = 'Export CSV';",
    ]) assert.ok(dashboard.includes(part), part);
    assert.ok(!dashboard.includes('Post saved') && (await (await fetch(local('/admin?token=ad&saved=2'))).text()).includes('<p role="status">Post saved</p>'));
    assert.deepEqual(await (await fetch(local('/admin/api/stats'))).json(), { views: 1234 });
    const edit = await (await fetch(local('/admin/posts/2/edit?token=ad'))).text();
    for (const part of [
      '<title>Edit post 2 – Blog admin</title>',
      '<form id="edit" method="post" action="/admin/posts/2?token=ad" enctype="multipart/form-data" aria-label="Edit post">',
      '<input type="hidden" name="_method" value="patch">',
      `<input type="hidden" name="_csrf" value="${adminCsrf('ad')}">`,
      '<input type="checkbox" name="post[featured]">',
      '<input id="cover" type="file" name="post[cover]" accept="image/*">',
      '<a href="#" id="preview">Preview</a>',
      '<form method="post" action="/admin/posts/2/archive?token=ad" aria-label="Archive">',
      '<a href="/admin/posts/2?token=ad" data-method="delete" rel="nofollow">Delete</a>',
    ]) assert.ok(edit.includes(part), part);
    const saved = await fetch(local('/admin/posts/2?token=ad'), { method: 'POST', body: 'post%5Btitle%5D=x', redirect: 'manual' });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.get('location'), '/admin?token=ad&saved=2');
    assert.equal(site.requests.at(-1).body, 'post%5Btitle%5D=x');
    assert.equal((await fetch(local('/admin/posts/2'))).status, 405);
  });

  await check('/outline/cases holds what an outline is checked against, /outline/shop a walk in two views with a card frame, /outline/echo a sign-in rendered later that echoes what is typed, and /outline/storm a page that never settles', async () => {
    const cases = await (await fetch(local('/outline/cases?token=oc'))).text();
    for (const part of [
      '<title>Checkout oc</title>',
      '<form aria-label="Shipping" method="post" action="/api/cart/shipping?token=oc">',
      '<p class="account">Account 4412 belongs to Jane</p>',
      '<input type="hidden" name="csrf" value="hidden-token">',
      "attachShadow({ mode: 'closed' })",
      'static formAssociated = true;',
      '<div role="listbox" id="words">',
      '<div contenteditable="true" aria-label="Message">',
      '<div onclick="void 0"><section aria-label="Notes">',
      '<span style="display:none">4000056655665556</span>',
      "$('pw').value = 'Tr0ub4dor&3';",
    ]) {
      assert.ok(cases.includes(part), part);
    }
    assert.equal(cases.match(/<tr><td>Order \d+<\/td>/g)?.length, 30);
    assert.equal(cases.match(/<tr><th scope="row">Invoice \d+<\/th>/g)?.length, 30);
    assert.equal(cases.match(/<li>Item \d+<\/li>/g)?.length, 60);
    const shop = await (await fetch(local('/outline/shop/checkout?token=os'))).text();
    assert.ok(shop.includes('<title>Shop os</title>') && shop.includes(`${site.origin('pay')}/outline/card?token=os`) && shop.includes("history.pushState({}, '', '/outline/shop/checkout?token=os')"), shop);
    const echo = await (await fetch(local('/outline/echo/next?token=oe'))).text();
    assert.ok(echo.includes('<title>Echo oe</title>') && echo.includes('<input type="password" id="f1" name="f1">') && echo.includes("'/outline/echo/next?token=oe'"), echo);
    const card = await (await fetch(local('/outline/card?token=os', 'pay'))).text();
    assert.ok(card.includes('autocomplete="cc-number"') && card.includes('id="check"'), card);
    const storm = await (await fetch(local('/outline/storm?token=st&rows=12'))).text();
    assert.ok(storm.includes('i < 12;') && storm.includes('requestAnimationFrame(storm)') && storm.includes('<tbody id="rows">'), storm);
    const divs = await (await fetch(local('/outline/storm?token=st&rows=12&layout=divs'))).text();
    assert.ok(divs.includes('<div id="rows">') && divs.includes('<button type="button">Reset</button>'), divs);
    const bare = await (await fetch(local('/outline/storm?token=st&layout=bare'))).text();
    assert.ok(bare.includes('i < 3000;') && !bare.includes('Reset</button>'), bare);
    assert.equal((await fetch(local('/outline/storm?rows=0'))).status, 400);
    assert.equal((await fetch(local('/outline/storm?layout=flat'))).status, 400);
  });

  await check('/snapshot/more holds elements made with names a parser never makes, SVG paint with url()s, the huge text on demand and a frame to focus', async () => {
    const more = await (await fetch(local('/snapshot/more?token=sm'))).text();
    for (const part of [
      '<title>Snapshot more sm</title>',
      "plant(HTML, 'SCRIPT', {}, 'window.plantedRan = 1')",
      "plant(SVG, 'Script', {}, 'window.plantedRan = 3')",
      `fill="url(${site.origin('cdn')}/snapshot/sprite.svg#grad)"`,
      "pre.textContent = 'x'.repeat(20_000_000);",
      '<iframe id="touch" src="frame?token=sm&amp;depth=2"',
      '<label for="named-for">Password</label>',
      '<form class="account" id="kept-out"><input name="nodeType" value="kept-out-sm"></form>',
      '<ul id="runs"></ul>',
    ])
      assert.ok(more.includes(part), part);
  });

  await check("/storage writes its storage, databases and cookies from secrets its source holds only base64-encoded, and refuses other origins' images", async () => {
    const res = await fetch(local('/storage?token=st'));
    assert.equal(res.headers.get('content-security-policy'), "img-src 'self'");
    const page = await res.text();
    assert.ok(page.includes(`atob('${storageEncoded('st')}')`), 'the secrets, encoded');
    assert.deepEqual(JSON.parse(Buffer.from(storageEncoded('st'), 'base64').toString()), storageSecrets('st'));
    for (const secret of Object.values(storageSecrets('st'))) assert.ok(!page.includes(secret), secret);
    for (const part of [
      '<input type="password" id="pw" name="pw" autocomplete="current-password">',
      "localStorage.setItem('remember', v);",
      "localStorage.setItem('resume', '/storage?step=2&v=' + encodeURIComponent(v));",
      "localStorage.setItem('form', JSON.stringify({ step: 2, v }).replace(/[\\u0080-\\uffff]/g, (c) => '\\\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));",
      "localStorage.setItem('quoted', JSON.stringify(v));",
      "localStorage.setItem('password', S.password);",
      "indexedDB.open(name, version)",
      "createIndex('by_title', 'title', { unique: false })",
      "console.error(S.console);",
      `img.src = '${site.origin('cdn')}/image.png?password=' + encodeURIComponent(S.blocked);`,
      "indexedDB.deleteDatabase('cache')",
      "indexedDB.open('slow', 2)",
      "req.onblocked = () => (document.body.dataset.slow = 'blocked');",
    ]) {
      assert.ok(page.includes(part), part);
    }
    assert.ok(page.includes(`<div class="card-frame"><iframe id="card" src="${site.origin('cdn')}/storage/frame?token=st"`), 'the card frame');
    const frame = await (await fetch(local('/storage/frame?token=st', 'cdn'))).text();
    assert.ok(frame.includes(`localStorage.setItem('cardSession', atob('${Buffer.from(storageFrameSecret('st')).toString('base64')}'))`) && !frame.includes(storageFrameSecret('st')), frame);
    const cookie = await fetch(local('/storage/cookie?token=st'));
    assert.deepEqual(cookie.headers.getSetCookie(), [`nc_store=${storageCookie('st')}; Path=/; SameSite=Strict; HttpOnly`, 'nc_refused=1; Path=/; SameSite=None', 'nc_scoped=1; Path=/storage/scoped']);
    assert.deepEqual(await (await fetch(local('/storage/api?token=st'))).json(), { ok: true });
    const heavy = await (await fetch(local('/storage/heavy?token=hv&keys=10&size=50', 'app'))).text();
    assert.ok(heavy.includes("for (let i = 0; i < 10; i++) localStorage.setItem('key-' + i, ('hv-' + i + '-').padEnd(50, 'v'));"), heavy);
    assert.equal((await fetch(local('/storage/heavy?keys=9000'))).status, 400);
    const records = await (await fetch(local('/storage/heavy?token=hv&keys=1&size=1&records=5', 'app'))).text();
    assert.ok(records.includes('if (5 > 0) {') && records.includes("indexedDB.open('heavy', 1)") && records.includes("indexedDB.open('touch', 1)"), records);
    assert.equal((await fetch(local('/storage/heavy?records=3000000'))).status, 400);
    const escaped = await (await fetch(local('/storage/heavy?token=hv&keys=1&size=1&escaped=5000', 'pay'))).text();
    assert.ok(escaped.includes('const escaped = 5000;') && escaped.includes('<input type="password" id="pw"') && escaped.includes("localStorage.setItem('held',"), escaped);
    assert.ok(!heavy.includes('id="pw"') && heavy.includes('const escaped = 0;'), heavy);
    assert.equal((await fetch(local('/storage/heavy?escaped=2000000'))).status, 400);
    assert.equal((await fetch(local('/storage?token=a%20b'))).status, 400);
  });

  await check('/snapshot/cases holds what a snapshot is checked against, with its frames, sheets and image', async () => {
    const cases = await (await fetch(local('/snapshot/cases?token=sc'))).text();
    for (const part of [
      '<title>Snapshot sc</title>',
      '<base href="/snapshot/">',
      '<link rel="stylesheet" href="plain.css?v=3&amp;token=sc">',
      `<link rel="stylesheet" href="${site.origin('cdn')}/snapshot/site.css?token=sc&amp;from=cdn">`,
      'content: "</style><script>window.bad = 1<\\/script>"; }\', $(\'inline\').sheet.cssRules.length);',
      '<p class="account">Account 4412 belongs to Jane</p>',
      '<input type="hidden" name="_csrf" value="csrf-sc">',
      `<iframe id="pay" src="${site.origin('pay')}/snapshot/card?token=sc"`,
      '<iframe id="sandboxed" sandbox="" srcdoc="<p>sandboxed frame</p>"',
      "attachShadow({ mode: 'closed' })",
      "$('pw').value = 'Tr0ub4dor&3';",
      'window.changeSheet = () =>',
      'window.changeMoved = () =>',
      '<link rel="stylesheet" href="moved.css?token=sc">',
      '<p class="moved" id="moved">',
    ]) {
      assert.ok(cases.includes(part), part);
    }
    assert.equal(cases.match(/<li>Item \d+<\/li>/g)?.length, 250);
    assert.equal(cases.match(/<tr><td>Row \d+<\/td><\/tr>/g)?.length, 300);
    assert.ok(cases.match(/\.big-\d+ \{/g)?.length === 600 && cases.length > 30_000, 'the style over 16 KB');
    const frame = await (await fetch(local('/snapshot/frame?token=sc'))).text();
    assert.ok(frame.includes('src="frame?token=sc&amp;depth=2"') && !(await (await fetch(local('/snapshot/frame?token=sc&depth=2'))).text()).includes('<iframe'), frame);
    assert.ok(frame.match(/\.frame-big-\d+ \{/g)?.length === 400 && frame.length > 20_000, "the frame's style over 16 KB");
    const card = await (await fetch(local('/snapshot/card?token=sc', 'pay'))).text();
    assert.ok(card.includes('autocomplete="cc-number"') && card.includes("value = '4111111111111111'"), card);
    assert.ok((await (await fetch(local('/snapshot/ad?token=sc&n=2', 'cdn'))).text()).includes('<p>Ad 2</p>'));
    const sheet = await fetch(local('/snapshot/site.css'));
    assert.equal(sheet.headers.get('content-type'), 'text/css');
    assert.ok((await sheet.text()).includes('@import url("imported.css");'));
    assert.equal((await fetch(local('/snapshot/style'))).headers.get('content-type'), 'text/css');
    assert.equal((await fetch(local('/snapshot/img/dot.png'))).headers.get('content-type'), 'image/png');
    const moved = await fetch(local('/snapshot/moved.css?token=sc'), { redirect: 'manual' });
    assert.ok(moved.status === 302 && moved.headers.get('location') === '/snapshot/moved/sheet.css?token=sc', `${moved.status} ${moved.headers.get('location')}`);
    const movedSheet = await (await fetch(local('/snapshot/moved.css?token=sc'))).text();
    assert.ok(movedSheet.includes('@import "more.css";') && movedSheet.includes('url("img/dot.png?v=10")'), movedSheet);
    assert.ok((await (await fetch(local('/snapshot/moved/more.css'))).text()).includes('.moved { color: maroon; }'));
    assert.equal((await fetch(local('/snapshot/moved/img/dot.png'))).headers.get('content-type'), 'image/png');
    const imports = await (await fetch(local('/snapshot/imports.css'))).text();
    assert.ok(imports.includes('@import url("moved.css?from=import");') && imports.includes('src: url("/redirect?to=/snapshot/font.woff2")') && cases.includes('<link rel="stylesheet" href="imports.css?token=sc">'), imports);
    const font = await fetch(local('/snapshot/font.woff2'));
    assert.ok(font.headers.get('content-type') === 'font/woff2' && Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString('latin1') === 'wOF2');
    assert.equal((await fetch(local('/snapshot/frame?depth=3'))).status, 400);
  });

  await check('/activity-leave asks before it is left, and links to /activity-next', async () => {
    const page = await (await fetch(local('/activity-leave?token=ac'))).text();
    assert.ok(page.includes('<title>Leave ac</title>') && page.includes('href="/activity-next?token=ac&amp;left=1"'), page);
    assert.ok(page.includes("addEventListener('beforeunload'") && page.includes('event.preventDefault()'), page);
  });

  await check('/status/<code> and an unknown path', async () => {
    assert.equal((await fetch(local('/status/503'))).status, 503);
    assert.equal((await fetch(local('/nope'))).status, 404);
  });

  await check('/slow with split=1 sends the headers before the body', async () => {
    const started = Date.now();
    const res = await fetch(local('/slow?ms=300&split=1&token=s'));
    // fetch() resolves on the headers; the site has not finished the response yet.
    const row = site.requests.find((r) => r.path === '/slow?ms=300&split=1&token=s');
    assert.equal(row.finishedAt, null, 'the response was still under way when the headers arrived');
    const text = await res.text();
    assert.ok(Date.now() - started >= 290, 'the body waited');
    assert.equal(JSON.parse(text).token, 's');
  });

  await check('/set-cookie and /api/private answer for /headers-page', async () => {
    const res = await fetch(local('/set-cookie?tab=A&phase=p1&run=r1'));
    assert.equal(res.headers.get('set-cookie'), `nc_session_A=${headerSecrets({ tab: 'A', phase: 'p1', run: 'r1' }).cookie}; Path=/; HttpOnly`);
    const page = await (await fetch(local('/headers-page?tab=A&phase=p1&run=r1'))).text();
    assert.ok(!page.includes(headerSecrets({ tab: 'A', phase: 'p1', run: 'r1' }).authorization), 'no secret in the page source');
  });

  await check('/sse sends n events and ends', async () => {
    const res = await fetch(local('/sse?n=3&interval=20&token=e'));
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const text = await res.text();
    const events = text.split('\n\n').filter((block) => block.includes('event: tick'));
    assert.equal(events.length, 3);
    assert.deepEqual(JSON.parse(events[2].match(/^data: (.*)$/m)[1]), { i: 2, token: 'e' });
  });

  await check('/titled has a title of its own, an empty one, or one with a code in a query string, and requests nothing', async () => {
    const titled = await (await fetch(local('/titled?token=tt'))).text();
    assert.ok(titled.includes('<title>Titled tt</title>') && !titled.includes('<script'), titled);
    const untitled = await (await fetch(local('/titled?token=tt&untitled=1'))).text();
    assert.ok(untitled.includes('<title></title>') && !untitled.includes('<script'), untitled);
    const coded = await (await fetch(local('/titled?token=tt&otp=482913'))).text();
    assert.ok(coded.includes('<title>Verify tt ?otp=482913</title>') && !coded.includes('<script'), coded);
  });

  await check('/typed serves a JSON body as each type it names, or with no type at all; /typed-page fetches each', async () => {
    for (const [as, type] of Object.entries(TYPED)) {
      const res = await fetch(local(`/typed?as=${as}&token=ty`));
      assert.equal(res.headers.get('content-type'), type, as);
      assert.deepEqual(await res.json(), { as, token: 'ty' });
    }
    assert.equal((await fetch(local('/typed?as=html'))).status, 400);
    const page = await (await fetch(local('/typed-page?token=ty'))).text();
    assert.ok(page.includes(JSON.stringify(Object.keys(TYPED))) && page.includes("fetch('/etag-asset?token=ty')"), page);
  });

  await check('/etag-asset answers its ETag with a 304 that has no body and no type', async () => {
    const first = await fetch(local('/etag-asset?token=et'));
    assert.deepEqual([first.status, first.headers.get('content-type'), first.headers.get('etag'), first.headers.get('cache-control')], [200, 'text/css', '"et"', 'no-cache']);
    assert.equal(await first.text(), '/* et */ body { color: teal; }');
    const again = await fetch(local('/etag-asset?token=et'), { headers: { 'if-none-match': '"et"' } });
    assert.deepEqual([again.status, again.headers.get('content-type'), await again.text()], [304, null, '']);
  });

  await check('/live-page opens a socket the site pushes over and an event stream, and sends a text and a binary frame', async () => {
    const page = await (await fetch(local('/live-page?token=lv&push=4&interval=20&frame=70000&sse=5&sseInterval=10&sseClose=2'))).text();
    assert.ok(page.includes('<title>Live lv</title>'), page);
    for (const part of [
      "'/ws?token=lv&push=4&interval=20'",
      "ws.send('lv-' + 'x'.repeat(70000))",
      'new Uint8Array(70000)',
      'window.closeLive = () => ws.close(1000',
      "new EventSource('/sse?n=5&interval=10&token=lv')",
      'if (log.sse.length === 2) { es.close();',
    ]) {
      assert.ok(page.includes(part), part);
    }
    assert.doesNotThrow(() => new Function(page.match(/<script>([\s\S]*)<\/script>/)[1]));
  });

  await check('the request log records each request, and waitFor awaits one', async () => {
    const waiting = site.waitFor((r) => r.path === '/api/items.json?token=logged', { what: 'the logged request' });
    await (await fetch(local('/api/items.json?token=logged', 'app'))).text();
    const row = await waiting;
    assert.equal(row.host, 'app');
    assert.equal(row.method, 'GET');
    assert.equal(row.status, 200);
    assert.ok(row.finishedAt >= row.at);
  });

  await check('WebSocket: text echo, binary echo and a frame over 64 KB', async () => {
    const { ws, messages } = await openSocket('/ws?token=w');
    ws.send('hello');
    ws.send(new Uint8Array([1, 2, 3]));
    const big = 'x'.repeat(70_000);
    ws.send(big);
    await until(() => messages.length === 3, 'three echoes');
    assert.equal(messages[0], 'echo:hello');
    assert.deepEqual([...new Uint8Array(messages[1])], [1, 2, 3]);
    assert.equal(messages[2], `echo:${big}`);
    const closed = new Promise((r) => (ws.onclose = (e) => r(e)));
    ws.close(1000, 'bye');
    const e = await closed;
    assert.equal(e.code, 1000);
    assert.equal(e.wasClean, true);
    const log = site.sockets.at(-1);
    await until(() => log.closedAt, 'the server to log the close');
    assert.equal(log.closeCode, 1000);
    assert.deepEqual(
      log.frames.filter((f) => f.dir === 'in').map((f) => (f.binary ? 'bin' : f.data.length)),
      [5, 'bin', 70_000],
    );
  });

  await check('WebSocket: quiet=1 answers nothing, and logs what it got', async () => {
    const { ws, messages } = await openSocket('/ws?token=q&quiet=1');
    ws.send('{"password":"pw-site-check"}');
    const log = site.sockets.at(-1);
    await until(() => log.frames.length === 1, 'the frame to reach the server');
    // Time for an echo to come back, were one sent.
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(messages, []);
    assert.deepEqual(log.frames.map((f) => [f.dir, f.data]), [['in', '{"password":"pw-site-check"}']]);
    ws.close(1000);
  });

  await check('WebSocket: push=N and close=<code> from the server', async () => {
    const { ws, messages } = await openSocket('/ws?token=p&push=3&interval=10&close=4001', 'app');
    const e = await new Promise((r) => (ws.onclose = (ev) => r(ev)));
    assert.equal(e.code, 4001);
    assert.deepEqual(
      messages.map((m) => JSON.parse(m).seq),
      [0, 1, 2],
    );
    assert.equal(JSON.parse(messages[0]).host, 'app');
  });

  await check('WebSocket, by hand: handshake, fragments, ping, unmasked reply, closing handshake', async () => {
    const c = await rawSocket('/ws?token=raw');
    assert.match(c.handshake(), /^HTTP\/1\.1 101 /);
    assert.match(c.handshake(), /Sec-WebSocket-Accept: [A-Za-z0-9+/]{27}=/);
    c.frame(0x1, 'frag', { fin: false });
    c.frame(0x0, 'men', { fin: false });
    c.frame(0x0, 'ted');
    c.frame(0x9, 'are you there');
    await until(() => c.frames.length >= 2, 'the echo and the pong');
    const [echo, pong] = c.frames;
    assert.deepEqual([echo.opcode, echo.fin, echo.masked, echo.payload.toString()], [0x1, true, false, 'echo:fragmented']);
    assert.deepEqual([pong.opcode, pong.payload.toString()], [0xa, 'are you there']);
    const code = Buffer.alloc(2);
    code.writeUInt16BE(1001);
    c.frame(0x8, code);
    await until(() => c.ended(), 'the server to end the connection');
    const close = c.frames.at(-1);
    assert.equal(close.opcode, 0x8);
    assert.equal(close.payload.readUInt16BE(0), 1001, 'the close code is echoed');
  });

  await check('WebSocket, by hand: an unmasked client frame is a protocol error (1002)', async () => {
    const c = await rawSocket('/ws?token=unmasked');
    c.socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
    await until(() => c.frames.some((f) => f.opcode === 0x8), 'a close frame');
    assert.equal(c.frames.find((f) => f.opcode === 0x8).payload.readUInt16BE(0), 1002);
    c.socket.destroy();
  });

  await check('a basePort puts the hosts on consecutive ports', async () => {
    // Another process can take a port between finding it free and the site
    // binding it. Then try other ports, and skip rather than pass if that
    // keeps happening.
    for (let attempt = 0; attempt < 5; attempt++) {
      const ports = await holdConsecutivePorts();
      if (!ports) break;
      await closeAll(ports.held);
      let fixed;
      try {
        fixed = await startSite({ basePort: ports.base });
      } catch (err) {
        if (err.code === 'EADDRINUSE') continue;
        throw err;
      }
      try {
        assert.deepEqual(
          HOSTS.map((h) => fixed.hosts[h].port),
          HOSTS.map((_, i) => ports.base + i),
        );
      } finally {
        await fixed.stop();
      }
      return;
    }
    throw new Skipped(`found no ${HOSTS.length} consecutive ports that stayed free until the site bound them`);
  });

  await check('a host that cannot bind closes the hosts bound before it', async () => {
    const ports = await holdConsecutivePorts();
    if (!ports) throw new Skipped(`found no ${HOSTS.length} consecutive free ports`);
    // The third host's port stays taken; the others are freed for the site.
    const taken = ports.held[2];
    await closeAll(ports.held.filter((server) => server !== taken));
    const before = await listening();
    try {
      const error = await startSite({ basePort: ports.base }).then(
        (started) => started.stop().then(() => null),
        (err) => err,
      );
      assert.equal(error?.code, 'EADDRINUSE', 'the site does not start');
      assert.equal(await listening(), before, 'the site leaves nothing listening');
      if (error.port !== ports.base + 2) throw new Skipped(`another process took port ${error.port} first`);
    } finally {
      await closeAll([taken]);
    }
  });

  await check('a basePort without room for every host is refused before anything binds', async () => {
    const before = await listening();
    await assert.rejects(startSite({ basePort: 65536 - HOSTS.length + 1 }), { name: 'RangeError', message: /leaves no room/ });
    assert.equal(await listening(), before);
  });
} finally {
  await site.stop();
}

console.log(`fixture site\n${results.join('\n')}`);

// Everything the checks started has been stopped. Anything that still keeps
// the process alive is a leak in the fixture site: name it and fail at once,
// rather than hold the runner up until its time limit.
setTimeout(() => {
  const held = JSON.stringify(process.getActiveResourcesInfo());
  process.stdout.write(`  FAIL nothing is left running at the end\n       still held 10 s later by: ${held}\n`, () => process.exit(1));
}, 10_000).unref();
