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
import { connect } from 'node:net';
import { bigJson, headerSecrets, HOSTS, randomJson, startSite } from './server.mjs';

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(`  ok   ${name}`);
  } catch (err) {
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
    for (const path of ['/blank', '/fetch-page?token=t', '/child?token=t', '/heavy-page?token=t']) {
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

  await check('/redirect follows its hops, also to another host', async () => {
    let res = await fetch(local('/redirect?hops=3&status=301&to=/api/items.json?token=r'), { redirect: 'manual' });
    assert.equal(res.status, 301);
    assert.match(res.headers.get('location'), /^\/redirect\?.*hops=2/);
    res = await fetch(local('/redirect?hops=1&host=cdn&to=/image.png'), { redirect: 'manual' });
    assert.equal(res.headers.get('location'), `${site.origin('cdn')}/image.png`);
    assert.equal((await fetch(local('/redirect?to=//elsewhere'), { redirect: 'manual' })).status, 400);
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
    const probe = await startSite();
    const base = probe.hosts.blog.port;
    await probe.stop();
    let fixed;
    try {
      fixed = await startSite({ basePort: base });
    } catch (err) {
      if (err.code === 'EADDRINUSE') return; // something took those ports meanwhile
      throw err;
    }
    try {
      assert.deepEqual(
        HOSTS.map((h) => fixed.hosts[h].port),
        HOSTS.map((_, i) => base + i),
      );
    } finally {
      await fixed.stop();
    }
  });
} finally {
  await site.stop();
}

console.log(`fixture site\n${results.join('\n')}`);
