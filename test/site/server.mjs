#!/usr/bin/env node
// The fixture site the browser tests record: a few hostnames under
// example.test, each on its own port, with the pages and endpoints the
// scenarios in test/e2e/ load. Dependency-free (node:http, and the WebSocket
// server in websocket.mjs).
//
//   node test/site/server.mjs                    blog.example.test:8790, pay :8791, cdn :8792, app :8793
//   node test/site/server.mjs --base-port 9790   the same hosts on 9790..9793
//
// The hostnames resolve only in a browser started with
//
//   --host-resolver-rules="MAP *.example.test 127.0.0.1"
//
// which the test harness always passes. That gives the scenarios real
// origins: blog.example.test and app.example.test are different origins, with
// their own cookies, renderer and site isolation, although both are served
// from this one process. Every listener binds 127.0.0.1 only.
//
// Used as a module by the harness: startSite() with no port picks free ports,
// so a run never collides with something already listening. With a basePort,
// a host whose port is taken makes it reject, after closing the hosts it had
// already bound, so a failed start leaves nothing listening. Each request and
// each WebSocket frame is logged (site.requests, site.sockets) and announced
// as an event, so a test can assert on what the site served, and await it,
// instead of guessing from timings.
//
// Pages call window.e2eSignal(name, detail) when a test has exposed one
// (puppeteer's page.exposeFunction), and set document.title to 'done' or
// 'error: ...' when their script has finished. Every page declares an empty
// favicon, so Chrome requests none and the requests a page makes are exactly
// the ones its source shows.

import { createCipheriv, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { acceptWebSocket } from './websocket.mjs';

export const HOSTS = ['blog', 'pay', 'cdn', 'app'];
export const DOMAIN = 'example.test';
export const DEFAULT_BASE_PORT = 8790;
/** The Chrome switch that makes the hostnames resolve to this site. */
export const HOST_RESOLVER_RULES = `MAP *.${DOMAIN} 127.0.0.1`;
const BIND = '127.0.0.1';

// ---------------------------------------------------------------------------
// Deterministic content
// ---------------------------------------------------------------------------

/** JSON of roughly `bytes` bytes that carries `token`, so a body can be found by search. Compresses well. */
export function bigJson(bytes, token = 'fixture-token') {
  const rows = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const row = { i, token, text: `row ${i} `.padEnd(80, 'x') };
    size += JSON.stringify(row).length + 1;
    rows.push(row);
  }
  return JSON.stringify({ token, count: rows.length, rows });
}

/** `n` bytes that look random but are the same for the same seed (AES-CTR keystream). */
export function noise(n, seed = 'noise') {
  const key = createHash('sha256').update(String(seed)).digest().subarray(0, 16);
  return createCipheriv('aes-128-ctr', key, Buffer.alloc(16)).update(Buffer.alloc(n));
}

/** JSON of exactly `bytes` bytes (at least about 20) whose content does not compress. */
export function randomJson(bytes, token = 'random') {
  const head = `{"token":${JSON.stringify(token)},"data":"`;
  const room = Math.max(0, bytes - head.length - 2);
  const data = noise(Math.ceil((room * 3) / 4) + 3, token)
    .toString('base64')
    .slice(0, room);
  return `${head}${data}"}`;
}

/**
 * The header values /headers-page hands out for one (tab, phase, run). The
 * page's source holds them only base64-encoded, so finding one in a HAR means
 * it was recorded from a header or a cookie.
 */
export function headerSecrets({ tab, phase, run }) {
  return {
    cookie: `ck-${phase}-${tab}-${run}`,
    authorization: `auth-${phase}-${tab}-${run}`,
    apiKey: `key-${phase}-${tab}-${run}`,
  };
}

/** The persisted-query hash /entry-facts sends over GET. Its first 8 characters name the operation. */
export const PERSISTED_QUERY_HASH = '3f9a1c2e5b7d9f00112233445566778899aabbccddeeff00112233445566778a';
/**
 * The CSRF token the shop's pages carry, in a <meta> tag and a hidden
 * field, for a token: its API refuses a write without it in X-CSRF-Token,
 * and its sign-in form one without it in _csrf.
 */
export const shopCsrf = (token) => `csrf-${token}-7f3a9c2e`;
/** The CSRF token the blog admin's edit form carries in a hidden field, and never shows. */
export const adminCsrf = (token) => `csrf-${token}-4b8e1d6a`;
/** The orders the shop's API lists; it numbers those it creates from 2001 on. */
export const SHOP_ORDERS = Object.freeze([
  Object.freeze({ id: 1001, status: 'paid' }),
  Object.freeze({ id: 1002, status: 'shipped' }),
  Object.freeze({ id: 1003, status: 'paid' }),
]);
/** The bytes /entry-facts POSTs as a binary body: not valid UTF-8. */
export const BINARY_BODY = [0, 1, 2, 253, 254, 255, 128, 10];
/** The bytes of the file /entry-facts uploads in a multipart form: a PNG signature, then bytes that are not UTF-8. */
export const BINARY_FILE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255, 254, 128];

/** The text /archive/legacy.txt serves in windows-1252, which a browser decodes. */
export const ARCHIVE_LEGACY_TEXT = 'caf\u00e9 cr\u00e8me br\u00fbl\u00e9e';
/** The session cookie /archive/cookie sets, for a token. */
export const archiveCookie = (token) => `${token}-cookie-5d2a9b`;
/** The stylesheet /archive/style.css serves, for a token. */
export const archiveStyle = (token) => `/* ${token} */ main { color: teal; }\n`;
/** The script /archive/app.js serves gzip-compressed, for a token: long enough that compressing it pays. */
export const archiveScript = (token) => `document.body.dataset.app = '${token}';\n/* ${'archive '.repeat(200)}*/\n`;

/**
 * What /storage holds for a token, which a capture recorded with Storage
 * and Console must mask or must never hold. The page's source carries them
 * only base64-encoded (storageEncoded()), so that finding one anywhere a
 * capture is kept means it was recorded from the page's storage, its log,
 * its cookies or its databases, never from the page's own body.
 *
 *   password       stored under the key `password`: masked by its key
 *   draftPassword  a `password` leaf of the JSON stored under `draft`: masked leaf by leaf
 *   card           a card number in the JSON stored under `checkout`: masked by the card rule
 *   bearer         a sign-in token stored under `authToken`: a class B value, recorded as it is
 *   record         the body of each IndexedDB record: never recorded
 *   console        what the page's script logs with console: never recorded
 *   blocked        the password in the query of an image the page's CSP refuses: masked in the browser's message
 */
export const storageSecrets = (token) => ({
  password: `Pw-${token}-9x!`,
  draftPassword: `Dp-${token}-7q!`,
  card: '4242424242424242',
  bearer: `bearer-${token}-kept`,
  record: `IDB-${token}-record`,
  console: `CONSOLE-${token}-said`,
  blocked: `Cq-${token}-5z!`,
});
/**
 * What the card frame of /storage stores, for a token: the frame sits inside
 * an element the browser test's Settings say never to describe, so it is
 * never recorded. Its source carries it only base64-encoded.
 */
export const storageFrameSecret = (token) => `Fr-${token}-2w!`;
/** storageSecrets() as the page's source carries them. */
export const storageEncoded = (token) => Buffer.from(JSON.stringify(storageSecrets(token))).toString('base64');
/** The session cookie /storage/cookie sets, for a token: a class B value, recorded as it is. */
export const storageCookie = (token) => `${token}-store-8c1e`;

/** A 1x1 transparent PNG. */
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
/** The body /snapshot/font.woff2 serves as font/woff2: a WOFF2 signature and bytes no font is made of, which Chrome loads and cannot decode. */
export const FONT = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0, 255, 254, 128, 1, 2, 3, 4]);

/**
 * The types /typed serves a body as, by the name its `as` takes: types of
 * text that a recorder may not take for text, and `none`, no Content-Type.
 */
export const TYPED = {
  'x-javascript': 'application/x-javascript',
  ecmascript: 'application/ecmascript',
  'problem-json': 'application/problem+json',
  'manifest-json': 'application/manifest+json',
  ndjson: 'application/x-ndjson',
  'atom-xml': 'application/atom+xml',
  'vnd-xml': 'application/vnd.example+xml',
  none: null,
};

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

/** Helpers every page script gets: signal() to a test that listens, postJson() to an endpoint. */
const PAGE_HELPERS = [
  'const signal = (name, detail) => { try { window.e2eSignal?.(name, detail); } catch {} };',
  'const postJson = (url, body) =>',
  "  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());",
].join('\n');

function html(title, body, script = '', head = '') {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>${title}</title>${head}</head>` +
    `<body>${body}${script ? `<script>${PAGE_HELPERS}\n${script}</script>` : ''}</body></html>`
  );
}

/** Runs `body` (async code), then sets the title to 'done', or to 'error: ...' if it threw. */
const finish = (body) =>
  `(async () => {\n${body}\ndocument.title = 'done'; signal('done');\n})().catch((e) => { document.title = 'error: ' + e; signal('error', String(e)); });`;

const pages = {
  blank: () => html('blank', '<p>blank</p>'),

  /** Fetches /api/items.json and POSTs to /api/echo: one document, one GET, one POST. */
  fetchPage: ({ token }) =>
    html(
      'loading',
      '<p id="out">loading</p>',
      finish(`
        const items = await (await fetch('/api/items.json?token=${token}')).json();
        const echo = await postJson('/api/echo', { hello: '${token}' });
        document.getElementById('out').textContent = items.items.length + ' items; echo ' + echo.received.hello;`),
    ),

  /** `n` sequential GETs of /json?bytes=200. */
  many: ({ n, token }) =>
    html('loading', '<p>many</p>', finish(`for (let i = 0; i < ${n}; i++) await (await fetch('/json?bytes=200&token=${token}-' + i)).text();`)),

  /** Sends `n` messages over /ws and waits for every echo. */
  wsPage: ({ n, token }) =>
    html(
      'loading',
      '<p>ws</p>',
      finish(`
        const ws = new WebSocket('ws://' + location.host + '/ws?token=${token}');
        await new Promise((resolve, reject) => {
          let got = 0;
          ws.onopen = () => { for (let i = 0; i < ${n}; i++) ws.send('${token}-' + i); };
          ws.onmessage = () => { if (++got === ${n}) resolve(); };
          ws.onerror = () => reject(new Error('socket error'));
        });`),
    ),

  /**
   * A socket that sends `frames` messages `gap` ms apart, waits for every
   * echo and closes with 1000. window.__ws keeps the page's clock for each step.
   */
  wsTimed: ({ token, frames, gap }) =>
    html(
      'loading',
      '<p>ws-timed</p>',
      `const log = (window.__ws = { sent: [], received: [] });
       log.createdAt = Date.now();
       const ws = new WebSocket('ws://' + location.host + '/ws?token=${token}');
       ws.onopen = () => {
         log.openAt = Date.now();
         let i = 0;
         const tick = () => {
           const msg = '${token}-' + i;
           log.sent.push({ msg, at: Date.now() });
           ws.send(msg);
           if (++i < ${frames}) setTimeout(tick, ${gap});
         };
         tick();
       };
       ws.onmessage = (e) => {
         log.received.push({ data: e.data, at: Date.now() });
         if (log.received.length === ${frames}) { log.closeCalledAt = Date.now(); ws.close(1000, 'bye'); }
       };
       ws.onerror = () => { log.errorAt = Date.now(); };
       ws.onclose = (e) => { log.closedAt = Date.now(); log.code = e.code; log.clean = e.wasClean; document.title = log.errorAt ? 'error: socket' : 'done'; };`,
    ),

  /** A socket to a port nothing listens on, refused before any handshake. */
  wsRefused: ({ token, port }) =>
    html(
      'loading',
      '<p>ws-refused</p>',
      `const log = (window.__ws = {});
       log.createdAt = Date.now();
       const ws = new WebSocket('ws://127.0.0.1:${port}/refused?token=${token}');
       ws.onopen = () => { log.openAt = Date.now(); };
       ws.onerror = () => { log.errorAt = Date.now(); };
       ws.onclose = (e) => { log.closedAt = Date.now(); log.code = e.code; document.title = 'done'; };`,
    ),

  /** An EventSource on /sse, closed by the page after `n` events. */
  ssePage: ({ n, interval, token }) =>
    html(
      'loading',
      '<p>sse</p>',
      finish(`
        window.__sse = [];
        const es = new EventSource('/sse?n=${n}&interval=${interval}&token=${token}');
        await new Promise((resolve, reject) => {
          es.addEventListener('tick', (e) => { window.__sse.push(e.data); if (window.__sse.length === ${n}) { es.close(); resolve(); } });
          es.onerror = () => { if (window.__sse.length < ${n}) { es.close(); reject(new Error('event stream failed')); } };
        });`),
    ),

  /**
   * A page with a title of its own, `Titled <token>`, or with an empty one
   * (untitled), or one that carries a one-time code as a query string does,
   * `Verify <token> ?otp=<otp>`, that requests nothing.
   */
  titled: ({ token, untitled, otp }) => html(untitled ? '' : otp ? `Verify ${token} ?otp=${otp}` : `Titled ${token}`, `<p>titled ${token}</p>`),

  /**
   * Fetches a body of each type of text /typed serves, one of no type at
   * all, and /etag-asset twice, the second time revalidated with a 304.
   */
  typedPage: ({ token }) =>
    html(
      'loading',
      '<p>typed</p>',
      finish(`
        for (const as of ${JSON.stringify(Object.keys(TYPED))}) await (await fetch('/typed?as=' + as + '&token=${token}')).text();
        await (await fetch('/etag-asset?token=${token}')).text();
        await (await fetch('/etag-asset?token=${token}')).text();`),
    ),

  /**
   * Live channels, left open: a WebSocket to /ws that the site pushes `push`
   * messages over, `interval` ms apart, on which the page sends a text frame
   * and a binary frame of `frame` bytes each (echoed back), and which
   * window.closeLive() closes with 1000; and an EventSource on /sse for `sse`
   * events `sseInterval` ms apart, which the page closes after `sseClose`.
   * window.__live keeps the page's clock for each step.
   */
  livePage: ({ token, push, interval, frame, sse, sseInterval, sseClose }) =>
    html(
      `Live ${token}`,
      '<p>live</p>',
      `const log = (window.__live = { received: [], sse: [] });
       log.createdAt = Date.now();
       const ws = new WebSocket('ws://' + location.host + '/ws?token=${token}&push=${push}&interval=${interval}');
       ws.binaryType = 'arraybuffer';
       ws.onopen = () => {
         log.openAt = Date.now();
         ws.send('${token}-' + 'x'.repeat(${frame}));
         const bytes = new Uint8Array(${frame});
         for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
         ws.send(bytes);
         log.sentAt = Date.now();
       };
       ws.onmessage = (e) => log.received.push({ at: Date.now(), binary: typeof e.data !== 'string', size: typeof e.data === 'string' ? e.data.length : e.data.byteLength });
       ws.onclose = (e) => { log.closedAt = Date.now(); log.code = e.code; };
       window.closeLive = () => ws.close(1000, 'bye');
       const es = new EventSource('/sse?n=${sse}&interval=${sseInterval}&token=${token}');
       es.addEventListener('tick', (e) => {
         log.sse.push({ at: Date.now(), id: e.lastEventId, data: e.data });
         if (log.sse.length === ${sseClose}) { es.close(); log.sseClosedAt = Date.now(); }
       });`,
    ),

  /**
   * Sets a cookie and calls an API with Authorization and X-Api-Key headers
   * while loading, then once more after the load event with the response body
   * held back 300 ms (split=1), so Network.loadingFinished comes after the
   * *ExtraInfo events that carry Cookie and Set-Cookie.
   */
  headersPage: ({ tab, phase, run, n }) => {
    const secrets = headerSecrets({ tab, phase, run });
    const b64 = (s) => Buffer.from(s).toString('base64');
    const q = `tab=${tab}&phase=${phase}&run=${run}`;
    return html(
      'loading',
      '<p>headers</p>',
      finish(`
        await (await fetch('/set-cookie?${q}')).text();
        const headers = { authorization: 'Bearer ' + atob('${b64(secrets.authorization)}'), 'x-api-key': atob('${b64(secrets.apiKey)}') };
        for (let i = 0; i < ${n}; i++) await (await fetch('/api/private?${q}&i=' + i, { headers })).text();
        if (document.readyState !== 'complete') await new Promise((r) => addEventListener('load', r, { once: true }));
        await new Promise((r) => setTimeout(r, 300));
        await (await fetch('/set-cookie?${q}&late=1')).text();
        await (await fetch('/api/private?${q}&i=late', { headers })).text();`),
    );
  },

  /**
   * A slow response is started first, then a large one; 'big-done' and
   * 'slow-done' are signalled with the body length as each arrives.
   */
  bodiesPage: ({ token, bytes, slowMs }) =>
    html(
      'loading',
      '<p>bodies</p>',
      finish(`
        const slow = fetch('/slow?ms=${slowMs}&bytes=200&token=${token}-slow').then((r) => r.text()).then((t) => signal('slow-done', t.length));
        const text = await (await fetch('/json?bytes=${bytes}&token=${token}')).text();
        signal('big-done', text.length);
        document.title = 'big-done';
        await slow;`),
    ),

  /**
   * One response body of each kind the body settings tell apart: JSON of
   * exactly `text` bytes that does not compress (/random), `binary` bytes of
   * application/octet-stream (/binary), a PNG, and a small JSON. Five
   * requests with the document.
   */
  bodiesMix: ({ token, text, binary }) =>
    html(
      'loading',
      '<p>bodies of every kind</p>',
      finish(`
        await (await fetch('/random?bytes=${text}&token=${token}-text')).text();
        await (await fetch('/binary?bytes=${binary}&seed=${token}-binary')).arrayBuffer();
        await (await fetch('/image.png?token=${token}')).arrayBuffer();
        await (await fetch('/api/items.json?token=${token}-small')).json();`),
    ),

  /**
   * The bodies a capture keeps as blobs on a server with the blobs feature:
   * JSON of exactly `text` bytes that does not compress (/random), fetched
   * twice, the second time under another URL, the same bytes both times; a
   * second such JSON, of its own; `binary` bytes of application/octet-stream
   * (/binary); a text/plain POST of exactly `post` bytes to /api/sink; a
   * small JSON; and over a WebSocket, a frame of exactly `frame` characters,
   * echoed back, before the socket closes. Eight requests with the document
   * and the socket.
   */
  blobsPage: ({ token, text, binary, post, frame }) =>
    html(
      'loading',
      '<p>blobs</p>',
      finish(`
        const T = '${token}';
        await (await fetch('/random?bytes=${text}&token=' + T + '-text')).text();
        await (await fetch('/random?bytes=${text}&token=' + T + '-text&again=1')).text();
        await (await fetch('/random?bytes=${text}&token=' + T + '-other')).text();
        await (await fetch('/binary?bytes=${binary}&seed=' + T + '-binary')).arrayBuffer();
        const body = T + ':' + 'p'.repeat(${post} - T.length - 1);
        await (await fetch('/api/sink?kind=' + T + '-post', { method: 'POST', headers: { 'content-type': 'text/plain' }, body })).json();
        await (await fetch('/api/items.json?token=' + T + '-small')).json();
        await new Promise((resolve, reject) => {
          const ws = new WebSocket('ws://' + location.host + '/ws?token=' + T + '-ws');
          ws.onopen = () => ws.send(T + ':' + 'w'.repeat(${frame} - T.length - 1));
          ws.onmessage = () => ws.close(1000, 'done');
          ws.onclose = () => resolve();
          ws.onerror = () => reject(new Error('the socket failed'));
        });`),
    ),

  /**
   * Large entries: a `big`-byte incompressible body, a socket that exchanges
   * `frames` messages of `frame` characters (each echoed) `gap` ms apart and
   * closes, `small` GETs and a POST after both, and with ws2=1 a second such
   * socket left open. window.__ov logs every frame the page saw.
   */
  heavyPage: ({ token, ws2, big, frames, frame, gap, small }) =>
    html(
      'loading',
      '<p>heavy</p>',
      `const log = (window.__ov = { one: [], two: [] });
       const rnd = (n) => {
         const bytes = new Uint8Array(Math.ceil(n * 3 / 4));
         for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
         let s = '';
         for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
         return btoa(s).slice(0, n);
       };
       const socket = (name, gap, keepOpen) => new Promise((resolve, reject) => {
         const events = log[name];
         const ws = new WebSocket('ws://' + location.host + '/ws?token=${token}-' + name);
         window['__ws_' + name] = ws;
         let got = 0;
         ws.onopen = () => {
           log[name + 'OpenAt'] = Date.now();
           let i = 0;
           const tick = () => {
             const msg = '${token}-' + name + '-' + i + ':' + rnd(${frame});
             events.push({ type: 'send', data: msg });
             ws.send(msg);
             if (++i < ${frames}) setTimeout(tick, gap);
           };
           tick();
         };
         ws.onmessage = (e) => {
           events.push({ type: 'receive', data: e.data });
           if (++got === ${frames}) { if (keepOpen) resolve(); else ws.close(1000, 'done'); }
         };
         ws.onerror = () => { log[name + 'Error'] = true; };
         ws.onclose = (e) => {
           log[name + 'Close'] = e.code;
           log[name + 'ClosedAt'] = Date.now();
           if (keepOpen) reject(new Error('socket ' + name + ' closed early: ' + e.code)); else resolve();
         };
       });
       ${finish(`
         log.big = (await (await fetch('/random?bytes=${big}&token=${token}')).text()).length;
         await socket('one', ${gap}, false);
         for (let i = 0; i < ${small}; i++) await (await fetch('/api/items.json?token=${token}-after-' + i)).json();
         log.echo = await postJson('/api/echo', { after: '${token}' });
         if (${ws2}) await socket('two', 100, true);`)}`,
    ),

  /**
   * The page a new tab opens: its first load is the document and an immediate
   * fetch of /api/items.json; 500 ms after the load event it POSTs to
   * /api/echo (traffic after the first load).
   */
  child: ({ token }) =>
    html(
      'loading',
      `<p id="out">child ${token}</p>`,
      finish(`
        const items = await (await fetch('/api/items.json?token=${token}')).json();
        if (document.readyState !== 'complete') await new Promise((r) => addEventListener('load', r, { once: true }));
        await new Promise((r) => setTimeout(r, 500));
        const echo = await postJson('/api/echo?token=${token}', { hello: '${token}' });
        document.getElementById('out').textContent = items.token + ' ' + echo.received.hello;`),
    ),

  /**
   * One control per way of opening a new tab on /child: a target=_blank link
   * to another origin (`other`), window.open, window.open with popup
   * features, and window.open('about:blank') navigated by script 300 ms later.
   */
  opener: ({ token, other }) => {
    const big = 'style="display:block;font-size:28px;margin:8px"';
    return html(
      'opener',
      `<a id="blank" ${big} href="${other}/child?token=${token}-blank" target="_blank">target=_blank</a>
       <button id="open" ${big} onclick="window.open('/child?token=${token}-open')">window.open</button>
       <button id="popup" ${big} onclick="window.open('/child?token=${token}-popup', 'pw-${token}', 'popup,width=420,height=320')">popup</button>
       <button id="later" ${big} onclick="openLater()">later</button>`,
      `window.openLater = () => {
         const w = window.open('about:blank');
         setTimeout(() => { w.location.href = '/child?token=${token}-later'; }, 300);
       };`,
    );
  },

  /** A page embedding another extension's web-accessible frame.html. */
  extFrame: ({ ext, token }) =>
    html(
      'loading',
      `<p>${token}</p><iframe id="f" src="chrome-extension://${ext}/frame.html"></iframe>`,
      finish(`await (await fetch('/api/items.json?token=${token}')).text();`),
    ),

  /**
   * A page that can be given another extension's frame later:
   * window.addFrame(extensionId) resolves 'loaded' on the frame's load event,
   * or after 5 s without one; window.fetchToken(t) fetches /api/items.json.
   */
  addFrame: ({ token }) =>
    html(
      'loading',
      `<p>${token}</p>`,
      `window.addFrame = (id) => new Promise((resolve) => {
         const f = document.createElement('iframe');
         const timer = setTimeout(() => resolve('no load event within 5 s'), 5000);
         f.onload = () => { clearTimeout(timer); resolve('loaded'); };
         f.src = 'chrome-extension://' + id + '/frame.html';
         document.body.appendChild(f);
       });
       window.fetchToken = (t) => fetch('/api/items.json?token=' + t).then((r) => r.text()).then(() => true);
       ${finish(`await (await fetch('/api/items.json?token=${token}')).text();`)}`,
    ),

  /**
   * Requests that each carry one of the entry facts docs/extension.md lists:
   * GraphQL calls (a name, a name only in the query, a batch of five, a
   * persisted query over GET), JSON-RPC calls (one and a batch), a form that
   * POSTs for PATCH and a multipart one with a binary file that POSTs for
   * PUT (both into the frame "sink", so the page stays), a POST with
   * X-HTTP-Method-Override, a binary POST body, the same file uploaded by
   * fetch as multipart form data, and a fetch that is redirected. Done once those are and a dedicated worker and an
   * out-of-process frame (on the site's address, another site) are ready:
   * window.fromWorker(tag) and window.fromFrame(tag) then each fetch
   * /api/items.json?token=<token><tag>-worker or -frame, once a test knows the
   * recorder has their sessions; the tag tells their fetches apart. The
   * link #next goes to /facts-next, which speculation rules ask Chrome to
   * prerender.
   */
  entryFacts: ({ token, framePort }) =>
    html(
      'loading',
      `<p>entry facts</p>
       <iframe name="sink" id="sink" src="about:blank"></iframe>
       <form id="patch" method="post" action="/form-sink?token=${token}-patch" target="sink">
         <input type="hidden" name="_method" value="PATCH"><input name="title" value="Hello">
       </form>
       <form id="put" method="post" action="/form-sink?token=${token}-put" target="sink" enctype="multipart/form-data">
         <input type="hidden" name="_method" value="PUT"><input type="file" name="cover" id="cover">
       </form>
       <iframe id="frame" src="http://127.0.0.1:${framePort}/facts-frame?token=${token}" onload="this.dataset.loaded = '1'"></iframe>
       <a id="next" href="/facts-next?token=${token}" style="display:block;font-size:28px;margin:8px">next</a>
       <script type="speculationrules">{"prerender":[{"source":"list","urls":["/facts-next?token=${token}"]}]}</script>`,
      `const T = '${token}';
       const submitTo = (form) => new Promise((resolve) => {
         document.getElementById('sink').addEventListener('load', resolve, { once: true });
         form.requestSubmit();
       });
       const worker = new Worker('/facts-worker.js?token=' + T);
       const workerReady = new Promise((resolve) => worker.addEventListener('message', resolve, { once: true }));
       window.fromWorker = (tag = '') => new Promise((resolve) => {
         worker.addEventListener('message', (e) => resolve(e.data), { once: true });
         worker.postMessage(tag);
       });
       const frame = document.getElementById('frame');
       window.fromFrame = (tag = '') => new Promise((resolve) => {
         addEventListener('message', function on(e) {
           if (e.data?.fetched !== 'frame') return;
           removeEventListener('message', on);
           resolve(e.data.fetched);
         });
         frame.contentWindow.postMessage({ fetch: tag }, '*');
       });
       ${finish(`
         const graphql = (body) => postJson('/graphql?token=' + T, body);
         await graphql({ operationName: 'SearchPosts', query: 'query SearchPosts($q: String!) { posts(q: $q) { id title } }', variables: { q: T } });
         await graphql({ query: 'query PostsPage { posts { id } }' });
         await graphql(['Viewer', 'Posts', 'Tags', 'Drafts', 'Stats'].map((n) => ({ operationName: n, query: 'query ' + n + ' { ' + n.toLowerCase() + ' { id } }' })));
         const persisted = { persistedQuery: { version: 1, sha256Hash: '${PERSISTED_QUERY_HASH}' } };
         await (await fetch('/graphql?token=' + T + '&extensions=' + encodeURIComponent(JSON.stringify(persisted)))).json();
         await postJson('/rpc?token=' + T, { jsonrpc: '2.0', method: 'cart.update', params: { qty: 2 }, id: 1 });
         await postJson('/rpc?token=' + T + '-batch', [{ jsonrpc: '2.0', method: 'cart.get', id: 1 }, { jsonrpc: '2.0', method: 'user.get', id: 2 }]);
         await submitTo(document.getElementById('patch'));
         const cover = new DataTransfer();
         cover.items.add(new File([new Uint8Array([${BINARY_FILE.join(', ')}])], 'cover.png', { type: 'image/png' }));
         document.getElementById('cover').files = cover.files;
         await submitTo(document.getElementById('put'));
         const upload = new FormData();
         upload.append('caption', T);
         upload.append('cover', cover.files[0]);
         await (await fetch('/api/echo?token=' + T + '-upload', { method: 'POST', body: upload })).text();
         await (await fetch('/api/echo?token=' + T + '-override', { method: 'POST', headers: { 'x-http-method-override': 'DELETE' } })).text();
         await (await fetch('/api/echo?token=' + T + '-binary', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array([${BINARY_BODY.join(', ')}]) })).text();
         await (await fetch('/redirect?to=' + encodeURIComponent('/api/items.json?token=' + T + '-redirected'))).json();
         await workerReady;
         if (!frame.dataset.loaded) await new Promise((r) => frame.addEventListener('load', r, { once: true }));`)}`,
    ),

  /** The out-of-process frame of /entry-facts: fetches /api/items.json?token=<token><tag>-frame when its parent posts { fetch: tag }. */
  factsFrame: ({ token }) =>
    html(
      'frame',
      '<p>frame</p>',
      `addEventListener('message', async (e) => {
         if (typeof e.data?.fetch !== 'string') return;
         await (await fetch('/api/items.json?token=${token}' + e.data.fetch + '-frame')).text();
         parent.postMessage({ fetched: 'frame' }, '*');
       });`,
    ),

  /**
   * The page /entry-facts links to and asks Chrome to prerender. It fetches
   * /api/items.json?token=<token>-next-prerendering while prerendered, or
   * -next-loaded when loaded as usual, then -next-shown once it is shown.
   */
  factsNext: ({ token }) =>
    html(
      'loading',
      '<p>next</p>',
      finish(`
        await (await fetch('/api/items.json?token=${token}-next-' + (document.prerendering ? 'prerendering' : 'loaded'))).text();
        if (document.prerendering) await new Promise((r) => document.addEventListener('prerenderingchange', r, { once: true }));
        await (await fetch('/api/items.json?token=${token}-next-shown')).text();`),
    ),

  /**
   * Two login forms with the same fields, a hidden CSRF token, a user name
   * and a password: #post sends them with POST to /login, #get with GET to
   * /welcome, which puts the password in the URL. The page holds no
   * credential: a test types them in.
   */
  login: ({ token }) =>
    html(
      'login',
      `<form id="post" method="post" action="/login">
         <input type="hidden" name="csrf" value="csrf-${token}">
         <input name="user" id="post-user" autocomplete="username">
         <input type="password" name="password" id="post-password" autocomplete="current-password">
         <button id="post-submit">Sign in</button>
       </form>
       <form id="get" method="get" action="/welcome">
         <input name="user" id="get-user">
         <input type="password" name="password" id="get-password">
         <button id="get-submit">Sign in</button>
       </form>`,
    ),

  /**
   * A sign-in whose password the page sends as XML, under names that say
   * nothing of it, written in each way a page writes a value into XML:
   * through XMLSerializer as element text (k) and as an attribute (v/@k),
   * whose escapes are &amp;, &lt;, &gt; and &quot;; as decimal (d) and hex
   * (h) character references; in a CDATA section (c), which writes "]]>"
   * as two sections; and with its first four characters in a CDATA section
   * and the rest as text after it (s). POSTed as application/xml to
   * /api/sink?kind=xml-login-<token>, which keeps what it got, and again,
   * with a <pad> element of 1,000,001 characters before them, as a body
   * too long for the masker to parse, to /api/sink?kind=xml-big-<token>;
   * then as JSON ({"u", "k"}) in a Blob part named user of a FormData, as a
   * page that uploads JSON beside files sends it, to
   * /api/sink?kind=xml-blob-<token>. The count of sign-ins sent is on body
   * data-signed-in. Ready at once.
   */
  xmlLogin: ({ token }) =>
    html(
      `XML login ${token}`,
      `<form id="login" aria-label="Sign in">
         <input id="user" name="user" autocomplete="username" aria-label="User">
         <input type="password" id="pw" name="pw" aria-label="Password">
         <button id="sign-in">Sign in</button>
       </form>`,
      `const $ = (id) => document.getElementById(id);
       $('login').addEventListener('submit', async (e) => {
         e.preventDefault();
         const pw = $('pw').value;
         const doc = document.implementation.createDocument(null, 'login', null);
         const add = (name) => doc.documentElement.appendChild(doc.createElement(name));
         add('u').append($('user').value);
         add('k').append(pw);
         add('v').setAttribute('k', pw);
         const references = (radix) => pw.replace(/[&<>"']/g, (c) => '&#' + (radix === 16 ? 'x' : '') + c.charCodeAt(0).toString(radix) + ';');
         const cdata = (s) => '<![CDATA[' + s.replaceAll(']]>', ']]]]><![CDATA[>') + ']]>';
         const text = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
         const more = '<d>' + references(10) + '</d><h>' + references(16) + '</h><c>' + cdata(pw) + '</c><s>' + cdata(pw.slice(0, 4)) + text(pw.slice(4)) + '</s>';
         const body = '<?xml version="1.0" encoding="UTF-8"?>\\n' + new XMLSerializer().serializeToString(doc).replace('</login>', more + '</login>');
         await (await fetch('/api/sink?kind=xml-login-${token}', { method: 'POST', headers: { 'content-type': 'application/xml' }, body })).text();
         const big = body.replace('<u>', '<pad>' + 'x'.repeat(1000001) + '</pad><u>');
         await (await fetch('/api/sink?kind=xml-big-${token}', { method: 'POST', headers: { 'content-type': 'application/xml' }, body: big })).text();
         const form = new FormData();
         form.append('user', new Blob([JSON.stringify({ u: $('user').value, k: pw })], { type: 'application/json' }));
         await (await fetch('/api/sink?kind=xml-blob-${token}', { method: 'POST', body: form })).text();
         document.body.dataset.signedIn = String(Number(document.body.dataset.signedIn || 0) + 1);
       });
       document.body.dataset.ready = 'yes';`,
    ),

  /**
   * A sign-in on a page in windows-1252, as a legacy site serves one: what
   * is typed into its password field (#pw), and a password of the page's
   * own (a hidden field named password, "grün-hpw<token>"), are sent by
   * three forms, urlencoded, text/plain and multipart, which a browser
   * writes in the page's charset, the characters it has not as numeric
   * character references (&#1087;). Sign in (#send) copies #pw into each
   * form's field k and submits each into a frame of its own, so that the
   * page stays; they go to /legacy-sink?kind=legacy-<form>-<token>. The
   * page is ASCII, served as text/html; charset=windows-1252. Ready at once.
   */
  legacyLogin: ({ token }) => {
    const form = (id, enctype) =>
      `<form id="${id}" method="post" action="/legacy-sink?kind=legacy-${id}-${token}" enctype="${enctype}" target="frame-${id}">` +
      `<input type="hidden" name="user" value="ada"><input type="hidden" name="k"><input type="hidden" name="password" value="gr&uuml;n-hpw${token}">` +
      `</form><iframe name="frame-${id}" title="${id}"></iframe>`;
    return html(
      `Legacy login ${token}`,
      `<input type="password" id="pw" aria-label="Password"> <button id="send">Sign in</button>` +
        form('url', 'application/x-www-form-urlencoded') +
        form('plain', 'text/plain') +
        form('multi', 'multipart/form-data'),
      `const $ = (id) => document.getElementById(id);
       $('send').addEventListener('click', () => {
         for (const id of ['url', 'plain', 'multi']) {
           $(id).elements.k.value = $('pw').value;
           $(id).submit();
         }
       });
       document.body.dataset.ready = 'yes';`,
    ).replace('<meta charset="utf-8">', '<meta charset="windows-1252">');
  },

  /** What POST /login answers: a page that says nothing of what it was sent. */
  signedIn: () => html('signed in', '<p>signed in</p>'),

  /**
   * The page /login's GET form goes to, with the password in its URL: it
   * loads an image and fetches /api/items.json, whose requests then carry
   * the URL as their Referer and initiator. It never shows the query. Its
   * form has no action, so it is sent to the page's URL, query and all; the
   * page keeps it from being sent.
   */
  welcome: () =>
    html(
      'loading',
      '<p>welcome</p><img id="img" src="/image.png"><form id="again" aria-label="Resend"><button id="again-button">Send again</button></form>',
      finish(`
        document.getElementById('again').addEventListener('submit', (e) => e.preventDefault());
        const img = document.getElementById('img');
        if (!img.complete) await new Promise((r) => img.addEventListener('load', r, { once: true }));
        await (await fetch('/api/items.json?token=welcome')).json();`),
    ),

  /** What a form posted to /form-sink got: its method and the size of its body. */
  formSink: ({ method, bytes }) => html('sink', `<p>${method} ${bytes} bytes</p>`),

  /**
   * What the page-activity scenarios do on a page: a link, a form that POSTs
   * and is redirected, route changes (pushState and a fragment), dialogs and
   * a popup, each from a button. Its title is "Activity <token>", which a
   * navigate event carries, so the page signals that it is ready on its body
   * (data-ready) rather than in its title. What each dialog was answered
   * with lands on the body too. It loads nothing else.
   */
  activity: ({ token }) =>
    html(
      `Activity ${token}`,
      `<h1>Activity</h1>
       <p><a id="next" href="/activity-next?token=${token}">next page</a></p>
       <form id="form" method="POST" action="/activity-post?token=${token}"><input name="q" value="${token}"><button id="send">Send</button></form>
       <p>
         <button id="push" onclick="history.pushState({}, '', '/activity/route?token=${token}'); document.title = 'Route ${token}'">route</button>
         <button id="hash" onclick="location.hash = 'section-2'">fragment</button>
         <button id="alert" onclick="alert('Saved ${token}')">alert</button>
         <button id="confirm" onclick="document.body.dataset.confirm = String(confirm('Delete ${token}?'))">confirm</button>
         <button id="prompt" onclick="document.body.dataset.prompt = String(prompt('New title for ${token}', ''))">prompt</button>
         <button id="password" onclick="document.body.dataset.password = String(prompt('Enter your password for ${token}', '') !== null)">password</button>
         <button id="open" onclick="window.open('/activity-popup?token=${token}')">popup</button>
       </p>`,
      'document.body.dataset.ready = "yes";',
    ),
  activityNext: ({ token }) =>
    html(`Next ${token}`, `<p>next</p><p><a id="back" href="javascript:history.back()">back</a></p>`, 'document.body.dataset.ready = "yes";'),
  activityPopup: ({ token }) => html(`Popup ${token}`, '<p>popup</p>', 'document.body.dataset.ready = "yes";'),
  /**
   * A page that asks before it is left, as an editor with unsaved changes
   * does: its link #away goes to /activity-next?token=<token>&left=1, and
   * Chrome shows the prompt to leave once the page has been clicked.
   */
  activityLeave: ({ token }) =>
    html(
      `Leave ${token}`,
      `<p><a id="away" href="/activity-next?token=${token}&amp;left=1">away</a></p>`,
      `addEventListener('beforeunload', (event) => { event.preventDefault(); event.returnValue = ''; });
       document.body.dataset.ready = "yes";`,
    ),
  /**
   * A page whose speculation rules ask Chrome to prerender the page its link
   * #ahead goes to, /activity-next?token=<token>&ahead=1.
   */
  activityAhead: ({ token }) =>
    html(
      `Ahead ${token}`,
      `<p><a id="ahead" href="/activity-next?token=${token}&amp;ahead=1">ahead</a></p>
       <script type="speculationrules">{"prerender":[{"source":"list","urls":["/activity-next?token=${token}&ahead=1"]}]}</script>`,
      'document.body.dataset.ready = "yes";',
    ),

  /**
   * What the page agent records (page/agent.js), one control for each thing
   * a descriptor says: a button with a test id, one named by aria-label, an
   * input button named by its value, plain text, a form with a label, a
   * password field, a checkbox inside its label, and a _method override (its
   * submit stays on the page), a table row, a scroller, open, closed and
   * slotted shadow DOM, a form in an open shadow root and a scroller in a
   * closed one, elements Settings' pageIgnore keeps out (.private,
   * [data-account]), and controls beside one, in a table row, a list item
   * and labelled by one, an editable region with text in it, an editor whose
   * list item holds a link and a mention chip, a button labelled by an
   * editable span, a list item with a custom combobox showing its choice,
   * and frames: one of pay.example.test, which is the same site, one of
   * the site's own address, another site, so an out-of-process frame, and
   * inside an element pageIgnore keeps out one of the page's own origin
   * and one of app.example.test, and one of cdn.example.test, which a
   * scenario excludes, with a srcdoc and a data: frame of its own (see
   * agentExcluded). window.fakeClick() clicks Save from the
   * page's script, an event that is not trusted. The page is tall enough to
   * scroll. Ready when every frame has loaded (body data-ready).
   */
  agent: ({ token, payFrame, otherFrame, hiddenFrame, excludedFrame }) =>
    html(
      `Agent ${token}`,
      `<header><nav aria-label="Primary"><a id="home" href="#top">Home</a></nav></header>
       <main>
         <h1>Agent</h1>
         <p>
           <button id="save" data-testid="save-post">Save</button>
           <button id="close" aria-label="Close dialog">x</button>
           <input type="button" id="publish" value="Publish">
           <span id="plain">Plain words ${token}</span>
         </p>
         <form id="edit" aria-label="Edit post" method="post" action="/agent-post?token=${token}&amp;password=fixture-${token}">
           <input type="hidden" name="_method" value="patch">
           <label for="title">Title</label> <input id="title" name="post[title]" placeholder="Post title">
           <label for="secret">Password</label> <input id="secret" type="password" name="password" autocomplete="current-password">
           <label id="remember-label"><input type="checkbox" id="remember" name="remember"> <span id="remember-text">Remember me</span></label>
           <button id="update" type="submit">Update</button>
         </form>
         <table aria-label="Posts"><tbody><tr id="row"><td>Spring update</td><td><button id="row-edit">Edit</button></td></tr><tr><td class="private">IBAN of ${token}</td><td><button id="copy">Copy</button></td></tr></tbody></table>
         <p><span id="acct" class="private">number of ${token}</span> <button id="acct-copy" aria-labelledby="acct">Copy number</button></p>
         <ul><li><span class="private">item of ${token}</span> <a id="acct-details" href="#acct">details</a></li></ul>
         <div id="scroller" aria-label="Log" tabindex="0" style="height:80px;width:300px;overflow:auto"><div style="height:2000px">log</div></div>
         <open-widget id="open" style="display:block;width:200px"></open-widget>
         <closed-widget id="closed" style="display:block;width:200px"></closed-widget>
         <slot-widget id="slotted" style="display:block;width:200px"><span>Slotted label</span></slot-widget>
         <form-widget id="shadow-form" style="display:block"></form-widget>
         <scroll-widget id="shadow-scroller" style="display:block;width:300px"></scroll-widget>
         <div class="private"><button id="private">Account ${token}</button></div>
         <p><button id="account" data-account="12">Account number ${token}</button></p>
         <div id="editor" contenteditable="true" style="min-height:24px">draft written in ${token}</div>
         <div id="notes" contenteditable="true"><ul><li>noted in ${token} <a id="note-link" href="#notes">link</a> <span id="mention" contenteditable="false" role="button">@chip-${token}</span></li></ul></div>
         <span id="lab" contenteditable="true">labelled in ${token}</span> <button id="labelled" aria-labelledby="lab">x</button>
         <ul><li><span role="combobox" tabindex="0">chosen in ${token}</span> <button id="pick">Pick</button></li></ul>
         <iframe id="pay" src="${payFrame}" width="320" height="120"></iframe>
         <iframe id="other" src="${otherFrame}" width="320" height="120"></iframe>
         <div class="private"><iframe id="hidden" src="/agent-frame?token=${token}-hidden" width="320" height="120"></iframe> <iframe id="hidden-cross" src="${hiddenFrame}" width="320" height="120"></iframe></div>
         <iframe id="excluded" src="${excludedFrame}" width="660" height="160"></iframe>
         <div style="height:3000px"></div>
       </main>`,
      `const shadow = (name, mode, markup) => customElements.define(name, class extends HTMLElement {
         constructor() {
           super();
           const root = this.attachShadow({ mode });
           root.innerHTML = markup;
           // A form in a shadow root submits nowhere: its submit stops at the root.
           root.addEventListener('submit', (e) => e.preventDefault());
         }
       });
       shadow('open-widget', 'open', '<button style="display:block;width:100%">Open inner</button>');
       shadow('closed-widget', 'closed', '<button style="display:block;width:100%">Closed inner</button>');
       shadow('slot-widget', 'open', '<button style="display:block;width:100%"><slot></slot></button>');
       shadow('form-widget', 'open', '<form aria-label="Shadow search" method="post" action="/agent-post"><input name="q" aria-label="Query"> <button id="find">Find</button></form>');
       shadow('scroll-widget', 'closed', '<div aria-label="Shadow log" tabindex="0" style="height:80px;overflow:auto"><div style="height:2000px">log</div></div>');
       document.getElementById('edit').addEventListener('submit', (e) => { e.preventDefault(); document.body.dataset.submitted = String(Number(document.body.dataset.submitted || 0) + 1); });
       window.fakeClick = () => document.getElementById('save').click();
       const frames = [...document.querySelectorAll('iframe')];
       Promise.all(frames.map((f) => new Promise((r) => (f.contentDocument?.readyState === 'complete' && f.src === f.contentWindow?.location.href ? r() : f.addEventListener('load', r, { once: true }))))).then(() => (document.body.dataset.ready = 'yes'));`,
    ),
  /**
   * Forms whose action is the document's URL, under a <base> that points
   * elsewhere: one with no action, whose fields named ownerDocument and
   * baseURI shadow the form's own, and a button whose formaction is empty
   * in a form whose action is another page's. Neither submit leaves the
   * page. Ready at once (body data-ready).
   */
  agentBase: ({ token }) =>
    html(
      `Base ${token}`,
      `<base href="/elsewhere/">
       <form id="plain" method="post" aria-label="No action"><input type="hidden" name="ownerDocument" value="x"><input type="hidden" name="baseURI" value="x"><input name="q" aria-label="Query"> <button id="send">Send</button></form>
       <form id="aimed" method="post" action="/agent-post"><button id="send-here" formaction="">Send here</button></form>`,
      `for (const form of document.forms) form.addEventListener('submit', (e) => e.preventDefault());
       document.body.dataset.ready = 'yes';`,
    ),
  /** A frame of /agent that a scenario excludes, with frames that are not of the web: a srcdoc one and a data: one, each with a button. */
  agentExcluded: ({ token }) =>
    html(
      `Excluded ${token}`,
      `<iframe id="inner-srcdoc" width="300" height="100" srcdoc="<button id=&quot;inner&quot;>Inner ${token}</button>"></iframe>
       <iframe id="inner-data" width="300" height="100" src="data:text/html,<button id=&quot;inner&quot;>Data ${token}</button>"></iframe>`,
    ),
  /** A frame of /agent: a button in a list item beside text pageIgnore keeps out (.private), and a card number field. */
  agentFrame: ({ token }) =>
    html(
      `Pay ${token}`,
      `<ul><li><span class="private">card of ${token}</span> <button id="pay-button">Pay now</button></li></ul> <label for="card">Card number</label> <input id="card" name="cardnumber" autocomplete="cc-number">`,
    ),

  /**
   * What a person types, chooses, picks, drops and drags, for the page
   * agent's inputs: a post form whose fields are named in every way a field
   * is (a label for it, a label around it, aria-label, aria-labelledby, a
   * placeholder only, a title only), a select, a checkbox, radios and a file
   * input, which Save sends as multipart; a search box that asks
   * /api/lookup as it is typed into; a chat whose Enter sends what was
   * typed and clears the field; a slider; a checkbox and a select in an open shadow
   * root, and a select and a file input in a closed one (window.closedFields); an editable region; a custom combobox
   * whose listbox options have data-value, one whose option holds an
   * element of class private, one whose listbox is inside one, and one
   * named "Memorable word", whose options are credentials; an editable
   * message holding an element of class private; a note; a letter; a memo; a field in an element of
   * class private, which a scenario never describes; fields classified by
   * autocomplete token lists (billing cc-number, section-a cc-csc) and by
   * the words of their names (passwordConfirm; footprint, which is none,
   * and orderId, an identifier the card rule leaves); a sign-in form whose
   * password (with a Show button that makes it text, and nothing else that
   * says it is one: its id, name and label say nothing), PIN and security
   * answer the page sends as JSON under names that say nothing (p, sa) or
   * something (userPin), and the password to /api/echo, which gives it
   * back in its response body; a card number in four boxes, which move the focus
   * on when full, and its security code, sent urlencoded (g1..g4, cvc), and
   * four more boxes whose names, ids and labels say nothing (h1..h4); a
   * form whose user and password the page fills by script, with events it
   * makes itself, as a password manager does, when window.fillAccount() is
   * called, sent as JSON (u, k), and a password field outside any form,
   * filled the same way, which its Go button sends (v); an HTML5
   * board whose card can be dragged to the other list; a sorter whose items
   * a pointer drags onto each other; a drop zone for files; a file input
   * to drop them on, and one whose drop the page takes itself, so that the
   * input does not change; and a frame of
   * pay.example.test with card fields (inputsPay). The post form and the
   * editor are saved every 500 ms while they change, as JSON to
   * /api/sink?kind=autosave. Every request goes to /api/sink, which echoes
   * nothing. Ready when the frame has loaded (body data-ready).
   */
  inputs: ({ token, payFrame }) =>
    html(
      `Inputs ${token}`,
      `<main>
         <h1>Inputs</h1>
         <form id="post" aria-label="Edit post" method="post" action="/api/sink?kind=post-form">
           <p><label for="title">Title</label> <input id="title" name="post[title]"></p>
           <p><label>Summary <textarea id="summary" name="post[summary]" rows="2"></textarea></label></p>
           <p><input id="tags" name="post[tags]" aria-label="Tags"></p>
           <p><span id="slug-label">Slug</span> <input id="slug" name="post[slug]" aria-labelledby="slug-label"></p>
           <p><input id="author" name="post[author]" placeholder="Author"></p>
           <p><input id="tz" name="post[tz]" title="Time zone"></p>
           <p><select id="status" name="post[status]" aria-label="Status"><option value="draft">Draft</option><option value="published">Published</option></select></p>
           <p><label><input type="checkbox" id="featured" name="post[featured]"> Featured</label>
              <label><input type="radio" id="vis-public" name="post[vis]" value="public" checked> Public</label>
              <label><input type="radio" id="vis-private" name="post[vis]" value="private"> Private</label></p>
           <p><label for="cover">Cover image</label> <input type="file" id="cover" name="post[cover]"></p>
           <p><button id="save">Save</button></p>
         </form>
         <form id="search" role="search" aria-label="Search" action="/api/sink"><input type="search" id="q" name="q" aria-label="Search posts" autocomplete="off"></form>
         <form id="chat" aria-label="Chat"><input id="say" name="say" aria-label="Say" autocomplete="off"></form>
         <p><input type="range" id="volume" name="volume" aria-label="Volume" min="0" max="100" value="10" style="width:600px"></p>
         <div id="body" contenteditable="true" role="textbox" aria-label="Body" style="min-height:24px;border:1px solid #888"></div>
         <div id="category" role="combobox" aria-label="Category" aria-controls="category-list" aria-expanded="false" tabindex="0">Choose</div>
         <ul id="category-list" role="listbox" aria-label="Categories" hidden>
           <li role="option" id="opt-news" data-value="cat-news">News</li>
           <li role="option" id="opt-travel" data-value="cat-travel">Travel</li>
         </ul>
         <div id="account" role="combobox" aria-label="Account" aria-controls="account-list" aria-expanded="false" tabindex="0">Choose</div>
         <ul id="account-list" role="listbox" hidden>
           <li role="option" id="acct-checking" data-value="acct-1">Checking <span class="private">acct-${token}</span></li>
         </ul>
         <div id="payee" role="combobox" aria-label="Payee" aria-controls="payee-list" aria-expanded="false" tabindex="0">Choose</div>
         <div class="private"><ul id="payee-list" role="listbox" hidden>
           <li role="option" id="payee-1" data-value="payee-${token}">Payee ${token}</li>
         </ul></div>
         <div id="message" contenteditable="true" role="textbox" aria-label="Message" style="min-height:24px;border:1px solid #888">Hi <span class="private">acct-${token}</span></div>
         <div id="word-pick" role="combobox" aria-label="Memorable word" aria-controls="word-list" aria-expanded="false" tabindex="0">Choose</div>
         <ul id="word-list" role="listbox" hidden>
           <li role="option" id="word-1" data-value="w-rose-${token}" data-testid="word-rose-${token}">rose-${token}</li>
           <li role="option" id="word-2" data-value="w-tulip-${token}" data-testid="word-tulip-${token}">tulip-${token}</li>
         </ul>
         <p><fields-open id="open-host"></fields-open> <fields-closed id="closed-host"></fields-closed></p>
         <p><input id="note" name="note" aria-label="Note"></p>
         <p><textarea id="letter" name="letter" aria-label="Letter" rows="2"></textarea></p>
         <p><input id="memo" name="memo" aria-label="Memo"></p>
         <p class="private"><input id="iban" name="iban" aria-label="IBAN"></p>
         <form id="details" aria-label="Details">
           <p><input id="billing-card" name="x1" autocomplete="billing cc-number" aria-label="Card on file"></p>
           <p><input id="section-csc" name="x2" autocomplete="section-a cc-csc" aria-label="Its code"></p>
           <p><input id="confirm" name="passwordConfirm" aria-label="Again"></p>
           <p><input id="footprint" name="footprint" aria-label="Footprint"></p>
           <p><input id="order-id" name="orderId" aria-label="Order"></p>
         </form>
         <form id="login" aria-label="Sign in">
           <p><input id="user" name="user" autocomplete="username" aria-label="User"></p>
           <p><input type="password" id="f7" name="k2" aria-label="Key"> <button type="button" id="show-pw">Show</button></p>
           <p><label for="pin">PIN</label> <input id="pin" name="userPin" inputmode="numeric"></p>
           <p><label for="answer">Security answer</label> <input id="answer" name="sa"></p>
           <p><button id="sign-in">Sign in</button></p>
         </form>
         <form id="card" aria-label="Card">
           <p><span id="card-label">Card number</span>
              <input id="g1" name="g1" maxlength="4" inputmode="numeric" aria-labelledby="card-label" size="4"><input id="g2" name="g2" maxlength="4" inputmode="numeric" size="4"><input id="g3" name="g3" maxlength="4" inputmode="numeric" size="4"><input id="g4" name="g4" maxlength="4" inputmode="numeric" size="4"></p>
           <p><label for="cvc">Security code</label> <input id="cvc" name="cvc" autocomplete="cc-csc" size="4"></p>
           <p><button id="pay">Pay</button></p>
         </form>
         <form id="card2" aria-label="Pay with">
           <p><input id="h1" name="h1" maxlength="4" inputmode="numeric" size="4"><input id="h2" name="h2" maxlength="4" inputmode="numeric" size="4"><input id="h3" name="h3" maxlength="4" inputmode="numeric" size="4"><input id="h4" name="h4" maxlength="4" inputmode="numeric" size="4"></p>
           <p><button id="pay2">Pay</button></p>
         </form>
         <p><input type="password" id="loose-pw" aria-label="Passphrase"> <button type="button" id="loose-go">Go</button></p>
         <form id="filled" aria-label="Continue">
           <p><input id="af-user" name="u" autocomplete="username" aria-label="Account"> <input type="password" id="af-pw" name="k" aria-label="Account key"></p>
           <p><button id="continue">Continue</button></p>
         </form>
         <div id="board" style="display:flex;gap:16px">
           <ul id="todo" aria-label="To do" style="min-width:150px;min-height:60px;border:1px solid #888"><li id="card-a" draggable="true" data-testid="card-a">Draft A</li></ul>
           <ul id="done" aria-label="Done" style="min-width:150px;min-height:60px;border:1px solid #888"></ul>
         </div>
         <div id="sorter" aria-label="Sorter" style="user-select:none;display:flex;gap:40px">
           <div id="item-1" role="button" tabindex="0" style="padding:12px;border:1px solid #888">Item one</div>
           <div id="slot-3" role="button" tabindex="0" style="padding:12px;border:1px solid #888">Slot three</div>
         </div>
         <div id="dropzone" role="region" aria-label="Drop files here" style="height:60px;border:1px dashed #888">Drop files here</div>
         <p><label for="upload">Upload</label> <input type="file" id="upload" name="upload" style="width:300px;height:60px"></p>
         <p><label for="upload-own">Upload here</label> <input type="file" id="upload-own" name="upload-own" style="width:300px;height:60px"></p>
         <iframe id="pay-frame" src="${payFrame}" width="420" height="140"></iframe>
       </main>`,
      `const $ = (id) => document.getElementById(id);
       const sink = (kind, body, headers = {}) => fetch('/api/sink?kind=' + kind, { method: 'POST', headers, body }).then((r) => r.text());
       const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       for (const form of document.forms) form.addEventListener('submit', (e) => e.preventDefault());
       $('post').addEventListener('submit', () => sink('post', new FormData($('post'))).then(() => count('saved')));
       // Typeahead: what is typed, asked for as it is typed.
       let lookup = null;
       $('q').addEventListener('input', () => {
         clearTimeout(lookup);
         lookup = setTimeout(() => fetch('/api/lookup?q=' + encodeURIComponent($('q').value)).then((r) => r.text()).then(() => count('looked')), 80);
       });
       // Fields in the shadow roots of custom elements, open and closed, as web-component form
       // libraries build them. The page keeps the closed root's fields, which a test cannot otherwise reach.
       const opened = $('open-host').attachShadow({ mode: 'open' });
       opened.innerHTML =
         '<label><input type="checkbox" id="notify" name="notify"> Notify me</label> <select id="size" name="size" aria-label="Size"><option value="s">Small</option><option value="l">Large</option></select>';
       const closed = $('closed-host').attachShadow({ mode: 'closed' });
       closed.innerHTML =
         '<select id="colour" name="colour" aria-label="Colour"><option value="red">Red</option><option value="blue">Blue</option></select> <label>Attachment <input type="file" id="attach" name="attach"></label>';
       window.closedFields = { colour: closed.getElementById('colour'), attach: closed.getElementById('attach') };
       // A chat: Enter sends what was typed, and the field is cleared for the next.
       $('chat').addEventListener('submit', () => {
         const said = $('say').value;
         $('say').value = '';
         sink('chat', said).then(() => count('said'));
       });
       // Autosave: the post's title and the editor's text, while they change.
       let saved = '';
       setInterval(() => {
         const draft = JSON.stringify({ title: $('title').value, body: $('body').innerText });
         if (draft === saved) return;
         saved = draft;
         sink('autosave', draft, { 'content-type': 'application/json' }).then(() => count('autosaved'));
       }, 500);
       // The custom comboboxes: a click opens the list, a click on an option chooses it and shows it.
       // From the keyboard, the arrows move aria-activedescendant over the options, and Enter chooses
       // the one it points at.
       const combobox = (box, list) => {
         const options = [...$(list).querySelectorAll('[role=option]')];
         const choose = (option) => {
           $(box).textContent = option.textContent;
           for (const other of options) other.setAttribute('aria-selected', String(other === option));
           $(list).hidden = true;
           $(box).setAttribute('aria-expanded', 'false');
           $(box).removeAttribute('aria-activedescendant');
         };
         $(box).addEventListener('click', () => {
           $(list).hidden = !$(list).hidden;
           $(box).setAttribute('aria-expanded', String(!$(list).hidden));
         });
         $(box).addEventListener('keydown', (e) => {
           const at = options.findIndex((o) => o.id === $(box).getAttribute('aria-activedescendant'));
           if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
             e.preventDefault();
             $(list).hidden = false;
             $(box).setAttribute('aria-expanded', 'true');
             const next = options[Math.max(0, Math.min(options.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
             $(box).setAttribute('aria-activedescendant', next.id);
           } else if (e.key === 'Enter' && at !== -1) {
             e.preventDefault();
             choose(options[at]);
           }
         });
         for (const option of options) option.addEventListener('click', () => choose(option));
       };
       combobox('category', 'category-list');
       combobox('account', 'account-list');
       combobox('payee', 'payee-list');
       combobox('word-pick', 'word-list');
       $('show-pw').addEventListener('click', () => ($('f7').type = $('f7').type === 'password' ? 'text' : 'password'));
       $('login').addEventListener('submit', async () => {
         await sink('login', JSON.stringify({ user: $('user').value, p: $('f7').value, userPin: $('pin').value, sa: $('answer').value }), { 'content-type': 'application/json' });
         // An API that gives back what it was sent.
         await postJson('/api/echo?kind=login-echo', { p: $('f7').value });
         count('signedIn');
       });
       // The card's boxes move the focus on when full.
       for (const [i, id] of ['g1', 'g2', 'g3'].entries()) $(id).addEventListener('input', () => $(id).value.length === 4 && $(['g2', 'g3', 'g4'][i]).focus());
       for (const [i, id] of ['h1', 'h2', 'h3'].entries()) $(id).addEventListener('input', () => $(id).value.length === 4 && $(['h2', 'h3', 'h4'][i]).focus());
       $('card2').addEventListener('submit', () => sink('card2', new URLSearchParams(new FormData($('card2'))), { 'content-type': 'application/x-www-form-urlencoded' }).then(() => count('paid2')));
       $('card').addEventListener('submit', () => sink('card', new URLSearchParams(new FormData($('card'))), { 'content-type': 'application/x-www-form-urlencoded' }).then(() => count('paid')));
       $('loose-go').addEventListener('click', () => sink('loose', JSON.stringify({ v: $('loose-pw').value }), { 'content-type': 'application/json' }).then(() => count('loose')));
       $('filled').addEventListener('submit', () => sink('filled', JSON.stringify({ u: $('af-user').value, k: $('af-pw').value }), { 'content-type': 'application/json' }).then(() => count('continued')));
       // HTML5 drag and drop: the card to the other list.
       $('card-a').addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'card-a'));
       for (const list of [$('todo'), $('done')]) {
         list.addEventListener('dragover', (e) => e.preventDefault());
         list.addEventListener('drop', (e) => {
           e.preventDefault();
           list.appendChild($('card-a'));
           count('moved');
         });
       }
       // A pointer drag: the item onto the slot, by pointerdown and pointerup.
       let held = null;
       $('item-1').addEventListener('pointerdown', () => (held = 'item-1'));
       $('slot-3').addEventListener('pointerup', () => {
         if (held) count('sorted');
         held = null;
       });
       $('upload-own').addEventListener('drop', (e) => {
         e.preventDefault();
         count('ownDropped');
       });
       $('dropzone').addEventListener('dragover', (e) => e.preventDefault());
       $('dropzone').addEventListener('drop', (e) => {
         e.preventDefault();
         $('dropzone').textContent = [...e.dataTransfer.files].map((f) => f.name).join(', ');
         count('dropped');
       });
       // A password manager's stand-in: values set by script, with events it makes itself, when a
       // test calls window.fillAccount(), as one fills a form after the page has loaded.
       const fill = () => {
         for (const [id, value] of [['af-user', 'ada'], ['af-pw', 'filled-${token}'], ['loose-pw', 'loose-${token}']]) {
           $(id).value = value;
           $(id).dispatchEvent(new Event('input', { bubbles: true }));
           $(id).dispatchEvent(new Event('change', { bubbles: true }));
         }
       };
       const frame = $('pay-frame');
       const framed = new Promise((r) => (frame.contentDocument?.readyState === 'complete' && frame.src === frame.contentWindow?.location.href ? r() : frame.addEventListener('load', r, { once: true })));
       window.fillAccount = fill;
       framed.then(() => {
         document.body.dataset.ready = 'yes';
       });`,
    ),
  /** The card frame of /inputs, on pay.example.test: a card number, expiry and security code by autocomplete, sent as JSON under names that say nothing of two of them. */
  inputsPay: ({ token }) =>
    html(
      `Pay ${token}`,
      `<form id="pay-form" aria-label="Pay">
         <label for="pan">Card</label> <input id="pan" name="pan-field" autocomplete="cc-number">
         <label for="exp">Expires</label> <input id="exp" name="e" autocomplete="cc-exp" size="5">
         <label for="csc">CVC</label> <input id="csc" name="cvc" autocomplete="cc-csc" size="4">
         <button id="frame-pay">Pay now</button>
       </form>`,
      `document.getElementById('pay-form').addEventListener('submit', (e) => {
         e.preventDefault();
         const v = (id) => document.getElementById(id).value;
         fetch('/api/sink?kind=frame-pay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number: v('pan'), exp: v('exp'), cvc: v('csc') }) })
           .then((r) => r.text())
           .then(() => (document.body.dataset.paid = 'yes'));
       });`,
    ),
  /**
   * A one-time code in six boxes of one digit each (inputmode numeric),
   * which move the focus on as each is typed. Verify sends the code joined
   * as JSON (code) and in an X-Verify header, then submits the form with GET
   * to /verified with the code in a hidden field (c), which redirects to
   * /welcome keeping the query, so that the code is in the redirect's
   * Location, the next page's URL and the Referer of what that page loads.
   * Ready at once.
   */
  inputsOtp: ({ token }) =>
    html(
      `Verify ${token}`,
      `<form id="otp" aria-label="Verify" method="get" action="/verified">
         <p id="otp-label">Code</p>
         <p>${[1, 2, 3, 4, 5, 6].map((i) => `<input id="d${i}" maxlength="1" inputmode="numeric" size="1" aria-label="Digit ${i}">`).join('')}</p>
         <input type="hidden" name="c" id="c">
         <button id="verify">Verify</button>
       </form>`,
      `const boxes = [1, 2, 3, 4, 5, 6].map((i) => document.getElementById('d' + i));
       boxes.forEach((box, i) => box.addEventListener('input', () => box.value && boxes[i + 1]?.focus()));
       const form = document.getElementById('otp');
       form.addEventListener('submit', async (e) => {
         e.preventDefault();
         const code = boxes.map((b) => b.value).join('');
         document.getElementById('c').value = code;
         await fetch('/api/sink?kind=otp', { method: 'POST', headers: { 'content-type': 'application/json', 'x-verify': code }, body: JSON.stringify({ code }) }).then((r) => r.text());
         form.submit();
       });
       document.body.dataset.ready = 'yes';`,
    ),

  /**
   * A one-time code that sends itself: six boxes of one digit each, which
   * move the focus on as each is typed. When the sixth is filled, the page
   * sends the code at once, from the listener that saw it, over a WebSocket
   * (/ws, quiet) and with fetch to /api/sink?kind=otp-auto&how=..., then
   * clears the boxes for the next. A paste, or text dropped on a box, the
   * page takes itself: it spreads the digits over the boxes by script and
   * sends them the same way. A field below says nothing of a code. Ready
   * when the socket is open.
   */
  otpAuto: ({ token }) =>
    html(
      `Verify ${token}`,
      `<form id="otp" aria-label="Verify">
         <p>${[1, 2, 3, 4, 5, 6].map((i) => `<input id="d${i}" maxlength="1" inputmode="numeric" size="1" aria-label="Digit ${i}">`).join('')}</p>
       </form>
       <p><input id="later" name="later" aria-label="Later"></p>`,
      `const boxes = [1, 2, 3, 4, 5, 6].map((i) => document.getElementById('d' + i));
       const ws = new WebSocket('ws://' + location.host + '/ws?quiet=1&token=${token}-otp');
       let sent = 0;
       const submit = (how) => {
         const code = boxes.map((b) => b.value).join('');
         if (code.length !== 6) return;
         ws.send(JSON.stringify({ code }));
         fetch('/api/sink?kind=otp-auto&how=' + how, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
           .then((r) => r.text())
           .then(() => (document.body.dataset.sent = String(++sent)));
         for (const b of boxes) b.value = '';
         boxes[0].focus();
       };
       const spread = (text, how) => {
         String(text).replace(/[^0-9]/g, '').slice(0, 6).split('').forEach((d, k) => (boxes[k].value = d));
         submit(how);
       };
       boxes.forEach((box, i) => {
         box.addEventListener('input', () => {
           if (box.value) boxes[i + 1]?.focus();
           submit('typed');
         });
         box.addEventListener('paste', (e) => {
           e.preventDefault();
           spread(e.clipboardData.getData('text/plain'), 'pasted');
         });
         box.addEventListener('drop', (e) => {
           e.preventDefault();
           spread(e.dataTransfer.getData('text/plain'), 'dropped');
         });
       });
       ws.onopen = () => (document.body.dataset.ready = 'yes');`,
    ),

  /**
   * Value links: a form whose values travel in each way a page sends them,
   * for the extension to link what was typed to where each request sent it.
   * An edit form saved with fetch as a JSON PATCH (title, a select, a
   * checkbox), whose title is also saved as JSON 400 ms after its last
   * input (autosave); a comment POSTed urlencoded; a search box that asks
   * /api/lookup as it is typed into (typeahead), at once for its first three
   * characters, lower-cased, and for what it holds 80 ms after the last
   * input; a caption and a file uploaded as multipart; a chat whose Enter
   * sends what was typed as a JSON frame over a WebSocket (/ws, which echoes
   * it); a tag added with a GraphQL mutation, in its variables; and a
   * sign-in whose password the page sends as JSON under a name that says
   * nothing of it (k). Each request goes to /api/sink (or /graphql, /api/lookup) and
   * counts in body data-*. The chat's socket opens when the chat is first
   * focused, after a capture has started. Ready at once.
   */
  links: ({ token }) =>
    html(
      `Links ${token}`,
      `<main>
         <h1>Links</h1>
         <form id="post" aria-label="Edit post">
           <p><label for="title">Title</label> <input id="title" name="post[title]"></p>
           <p><select id="status" name="post[status]" aria-label="Status"><option value="draft">Draft</option><option value="published">Published</option></select>
              <label><input type="checkbox" id="featured" name="post[featured]"> Featured</label></p>
           <p><button id="save">Save</button></p>
         </form>
         <form id="comment" aria-label="Comment">
           <p><label for="comment-body">Comment</label> <textarea id="comment-body" name="comment[body]" rows="2"></textarea></p>
           <p><button id="send-comment">Send</button></p>
         </form>
         <p><input type="search" id="q" name="q" aria-label="Search posts" autocomplete="off"></p>
         <form id="upload" aria-label="Upload">
           <p><label for="caption">Caption</label> <input id="caption" name="caption"></p>
           <p><label for="cover">Cover image</label> <input type="file" id="cover" name="cover"></p>
           <p><button id="upload-go">Upload</button></p>
         </form>
         <form id="chat" aria-label="Chat"><input id="say" name="say" aria-label="Message" autocomplete="off"></form>
         <form id="tag" aria-label="Tag">
           <p><label for="tag-name">Tag</label> <input id="tag-name" name="tag"> <button id="add-tag">Add tag</button></p>
         </form>
         <form id="login" aria-label="Sign in">
           <p><input id="user" name="user" autocomplete="username" aria-label="User"> <input type="password" id="pw" name="pw" aria-label="Password"></p>
           <p><button id="sign-in">Sign in</button></p>
         </form>
       </main>`,
      `const $ = (id) => document.getElementById(id);
       const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       for (const form of document.forms) form.addEventListener('submit', (e) => e.preventDefault());
       const json = { 'content-type': 'application/json' };
       $('post').addEventListener('submit', () =>
         fetch('/api/sink?kind=links-patch', { method: 'PATCH', headers: json, body: JSON.stringify({ post: { title: $('title').value, status: $('status').value, featured: $('featured').checked } }) })
           .then((r) => r.text())
           .then(() => count('saved')));
       $('comment').addEventListener('submit', () =>
         fetch('/api/sink?kind=links-comment', { method: 'POST', body: new URLSearchParams(new FormData($('comment'))) }).then((r) => r.text()).then(() => count('commented')));
       // Autosave: the title, as JSON, 400 ms after its last input when it
       // changed: later than the agent reports what a field holds, within
       // 250 ms of an input, so that what it saves has been reported first.
       let saved = '';
       let autosave = null;
       $('title').addEventListener('input', () => {
         clearTimeout(autosave);
         autosave = setTimeout(() => {
           const draft = JSON.stringify({ title: $('title').value });
           if (draft === saved) return;
           saved = draft;
           fetch('/api/sink?kind=links-autosave', { method: 'PUT', headers: json, body: draft }).then((r) => r.text()).then(() => count('autosaved'));
         }, 400);
       });
       // Typeahead: asked at once for the first three characters, lower-cased, and for what was
       // typed 80 ms after the last input.
       const ask = (q) => fetch('/api/lookup?q=' + encodeURIComponent(q)).then((r) => r.text()).then(() => count('looked'));
       let lookup = null;
       $('q').addEventListener('input', () => {
         clearTimeout(lookup);
         if ($('q').value.length === 3) ask($('q').value.toLowerCase());
         lookup = setTimeout(() => ask($('q').value), 80);
       });
       $('upload').addEventListener('submit', () =>
         fetch('/api/sink?kind=links-upload', { method: 'POST', body: new FormData($('upload')) }).then((r) => r.text()).then(() => count('uploaded')));
       // The chat's socket opens when the chat is first used, so that a capture started after the page loaded sees it open.
       let ws = null;
       const socket = () => {
         if (!ws) {
           ws = new WebSocket('ws://' + location.host + '/ws?token=${token}-links');
           ws.onmessage = () => count('said');
           ws.opened = new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
         }
         return ws.opened;
       };
       $('say').addEventListener('focus', socket);
       $('chat').addEventListener('submit', async () => {
         const text = $('say').value;
         $('say').value = '';
         await socket();
         ws.send(JSON.stringify({ type: 'say', text }));
       });
       $('tag').addEventListener('submit', () =>
         postJson('/graphql?kind=links-tag', { operationName: 'AddTag', query: 'mutation AddTag($name: String!) { addTag(name: $name) { id } }', variables: { name: $('tag-name').value } }).then(() => count('tagged')));
       $('login').addEventListener('submit', () =>
         fetch('/api/sink?kind=links-login', { method: 'POST', headers: json, body: JSON.stringify({ u: $('user').value, k: $('pw').value }) }).then((r) => r.text()).then(() => count('signedIn')));
       document.body.dataset.ready = 'yes';`,
    ),

  /**
   * The walk `netcapture timeline` is tested on with the Light preset
   * (test/e2e/scenarios/light-timeline.mjs), a person editing a post:
   * /timeline lists it, and its link #edit goes to /timeline/edit. Each
   * timeline page is ready when its body's data-ready is yes, and counts
   * what came back on its body (data-*).
   */
  timelineList: ({ token }) =>
    html(
      `Posts ${token}`,
      `<main><h1>Posts</h1><table aria-label="Posts"><tr><td>Spring update</td><td><a id="edit" href="/timeline/edit?token=${token}">Edit</a></td></tr></table></main>`,
      'document.body.dataset.ready = "yes";',
    ),
  /**
   * The edit page. It loads a stylesheet, an image and a script, asks for
   * the post's revisions (a fetch), and then, by timer every 700 ms, 40
   * times at most, for notifications (GET /api/notifications) and the
   * unread count (POST /graphql, operation Unread), as pages poll. It
   * autosaves the title (PUT JSON) 400 ms after it was last typed into;
   * Search asks GraphQL for SearchPosts; Save submits the form "Edit post",
   * a POST that /timeline/save answers with a redirect to /timeline/post. A
   * button's name, set by script, holds what would reverse a terminal's line
   * (U+202E) and colour it (an escape), as any page can write.
   */
  timelineEdit: ({ token }) =>
    html(
      `Edit post ${token}`,
      `<link rel="stylesheet" href="/timeline/app.css?token=${token}">
       <main><h1>Edit post</h1>
         <p><img src="/image.png?token=${token}-logo" alt="" width="1" height="1"></p>
         <form id="post" method="POST" action="/timeline/save?token=${token}" aria-label="Edit post">
           <p><label for="title">Title</label> <input id="title" name="title" autocomplete="off"></p>
           <p><button id="save">Save</button></p>
         </form>
         <p><button id="search" type="button">Search</button> <button id="odd" type="button">odd</button></p>
       </main>
       <script src="/timeline/app.js?token=${token}"></script>`,
      `const $ = (id) => document.getElementById(id);
       const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       fetch('/api/items.json?token=${token}-revisions').then((r) => r.text()).then(() => count('revisions'));
       let polls = 0;
       const poll = () => {
         if (polls++ >= 40) return;
         fetch('/api/notifications?token=${token}&since=' + polls).then((r) => r.text()).then(() => count('polled'));
         postJson('/graphql?token=${token}', { operationName: 'Unread', query: 'query Unread { unread }' }).then(() => count('unread'));
         setTimeout(poll, 700);
       };
       setTimeout(poll, 700);
       let saved = '';
       let autosave = null;
       $('title').addEventListener('input', () => {
         clearTimeout(autosave);
         autosave = setTimeout(() => {
           const draft = JSON.stringify({ title: $('title').value });
           if (draft === saved) return;
           saved = draft;
           fetch('/api/sink?kind=timeline-autosave', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: draft }).then((r) => r.text()).then(() => count('autosaved'));
         }, 400);
       });
       $('search').addEventListener('click', () =>
         postJson('/graphql?token=${token}', { operationName: 'SearchPosts', query: 'query SearchPosts { posts { id } }' }).then(() => count('searched')));
       $('odd').setAttribute('aria-label', 'Delete \\u202epost \\u001b[31mnow');
       document.body.dataset.ready = 'yes';`,
    ),
  /**
   * The post, after Save: as it loads, it opens a WebSocket for presence,
   * sends "here" and closes it once its echo is back (present); Comments
   * changes the route with pushState, as a single-page app does, and asks
   * for the comments (a fetch); Live opens another socket, sends a message
   * and closes it once its echo is back (closed), each closed so that it is
   * filed before Stop; the page is tall, and scrolled to its end asks for
   * more posts (a fetch), once. Its title has quotes in it.
   */
  timelinePost: ({ token }) =>
    html(
      `Post "42" ${token}`,
      `<main><h1>Spring update</h1><p><button id="comments" type="button">Comments</button> <button id="live" type="button">Live</button></p><div style="height: 4000px"></div><p id="end">end</p></main>`,
      `const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       const presence = new WebSocket('ws://' + location.host + '/ws?token=${token}-presence');
       presence.onopen = () => presence.send('here');
       presence.onmessage = () => presence.close(1000, 'done');
       presence.onclose = () => count('present');
       document.getElementById('comments').addEventListener('click', () => {
         history.pushState({}, '', '/timeline/post/comments?token=${token}');
         fetch('/api/items.json?token=${token}-comments').then((r) => r.text()).then(() => count('comments'));
       });
       document.getElementById('live').addEventListener('click', () => {
         const ws = new WebSocket('ws://' + location.host + '/ws?token=${token}-live');
         ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', channel: 'posts' }));
         ws.onmessage = () => { count('said'); ws.close(1000, 'done'); };
         ws.onclose = () => count('closed');
       });
       let more = false;
       addEventListener('scrollend', () => {
         if (more || innerHeight + scrollY < document.documentElement.scrollHeight - 50) return;
         more = true;
         fetch('/api/items.json?token=${token}-more').then((r) => r.text()).then(() => count('more'));
       });
       document.body.dataset.ready = 'yes';`,
    ),
  /**
   * Another tab's page, which asks for its items by timer, every second, 12
   * times at most: requests no action of another tab is to be listed with.
   */
  timelineOther: ({ token }) =>
    html(
      `Other ${token}`,
      '<p>other</p>',
      `let n = 0;
       const tick = () => {
         if (n++ >= 12) return;
         fetch('/api/items.json?token=${token}-other&n=' + n).then((r) => r.text()).then(() => (document.body.dataset.ticks = String(n)));
         setTimeout(tick, 1000);
       };
       tick();
       document.body.dataset.ready = 'yes';`,
    ),

  /**
   * The shop the endpoint inventory is read from (netcapture endpoints): a
   * server-rendered page with a CSRF token in a <meta> tag, which its
   * script sends back in an X-CSRF-Token header, and the JSON API it calls.
   * As it loads, it reads the cart, the orders, and the first order by the
   * id the list gave; asks GraphQL for products; sends a beacon to the cdn
   * host, which serves no pages; subscribes over a WebSocket, which pushes
   * two events, and reads three messages of an event stream, closing both
   * so that they are filed before Stop. A person searches, which asks a
   * typeahead as they type; finds a customer by email; saves the customer,
   * which the API refuses (422) without an email; places an order, whose
   * new id the page then reads the order by; asks for an order there is
   * not (404); opens an order's page, and signs in with a form POSTed and
   * redirected back. Each step counts itself on document.body.dataset.
   */
  shop: ({ token, cdn }) =>
    html(
      `Shop ${token}`,
      `<link rel="stylesheet" href="/shop/shop.css?v=1">
       <main><h1>Shop</h1>
         <p><img src="${cdn}/shop/logo.png?v=1" alt="" width="1" height="1"></p>
         <p><label for="q">Search products</label> <input id="q" autocomplete="off"></p>
         <p><label for="email">Email</label> <input id="email" value="ada@example.com" autocomplete="off">
            <button id="find" type="button">Find customer</button> <button id="customer" type="button">Save customer</button></p>
         <p><button id="order" type="button">Place order</button> <button id="missing" type="button">Missing order</button></p>
         <p><a id="open" href="/shop/orders/1001?token=${token}">Order 1001</a> <a id="sign-in" href="/shop/sign-in?token=${token}">Sign in</a></p>
       </main>
       <script src="/shop/shop.js?v=1"></script>`,
      `const $ = (id) => document.getElementById(id);
       const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       const csrf = document.querySelector('meta[name="csrf-token"]').content;
       const api = (path, init = {}) =>
         fetch(path, { ...init, headers: { 'x-csrf-token': csrf, ...(init.body ? { 'content-type': 'application/json' } : {}) } })
           .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
       (async () => {
         await api('/shop/api/cart');
         const orders = (await api('/shop/api/orders')).body;
         await api('/shop/api/orders/' + orders.items[0].id);
         await postJson('/graphql?token=${token}', { operationName: 'SearchProducts', query: 'query SearchProducts($q: String!) { products(q: $q) { id } }', variables: { q: 'tea' } });
         navigator.sendBeacon('${cdn}/v2/collect?token=${token}', JSON.stringify({ event: 'view', page: 'shop' }));
         await new Promise((resolve) => {
           const ws = new WebSocket('ws://' + location.host + '/ws?quiet=1&feed=shop&token=${token}-shop');
           let pushed = 0;
           ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', channel: 'cart' }));
           ws.onmessage = () => { if (++pushed === 2) ws.close(1000, 'done'); };
           ws.onclose = resolve;
         });
         await new Promise((resolve) => {
           const es = new EventSource('/sse?n=3&interval=30&token=${token}-shop');
           let ticks = 0;
           es.addEventListener('tick', () => { if (++ticks === 3) { es.close(); resolve(); } });
         });
         document.body.dataset.ready = 'yes';
       })();
       let typing = null;
       $('q').addEventListener('input', () => {
         clearTimeout(typing);
         typing = setTimeout(() => fetch('/api/lookup?q=' + encodeURIComponent($('q').value)).then((r) => r.text()).then(() => count('looked')), 80);
       });
       $('find').addEventListener('click', () => api('/shop/api/customers/lookup?email=' + encodeURIComponent($('email').value)).then(() => count('found')));
       $('customer').addEventListener('click', () =>
         api('/shop/api/cart/customer', { method: 'PATCH', body: JSON.stringify({ email: $('email').value }) }).then(() => count('saved')));
       $('order').addEventListener('click', async () => {
         const made = (await api('/shop/api/orders', { method: 'POST', body: JSON.stringify({ sku: 'tea-01', qty: 2 }) })).body;
         await api('/shop/api/orders/' + made.order.id);
         count('ordered');
       });
       $('missing').addEventListener('click', () => api('/shop/api/orders/999999').then(() => count('missed')));`,
      `<meta name="csrf-token" content="${shopCsrf(token)}">`,
    ),
  /**
   * The page a WACZ export is read back from (netcapture export --format
   * wacz): its responses come from Chrome in each of the forms a WARC record
   * must undo. Its stylesheet carries an ETag and no-cache, so that a second
   * visit revalidates it (a 304 with the body Chrome kept); its script is
   * served gzip-compressed and a text in windows-1252, which Chrome decodes;
   * its image comes through a redirect, and an image is inlined as data:.
   * As it loads it takes a session cookie, which its later requests send
   * back, sends a JSON POST and a urlencoded PUT, which a replay tool looks
   * up by their bodies, a POST to another origin with a header that needs a
   * preflight, and a beacon, and aborts a request it made. A sign-in form
   * POSTs a password and is answered with a page, a document loaded by
   * POST, which links back for the second visit. Ready when the last request
   * of its visit (/archive/done) is answered.
   */
  archive: ({ token, visit, app }) =>
    html(
      `Archive ${token}`,
      `<link rel="stylesheet" href="/archive/style.css?token=${token}">
       <main><h1>Archive</h1>
         <p><img id="logo" src="/redirect?to=/archive/logo.png" alt="" width="1" height="1">
            <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="" width="1" height="1"></p>
         <form id="form" method="POST" action="/archive/sign-in?token=${token}" aria-label="Sign in">
           <label>User <input id="user" name="user" autocomplete="off"></label>
           <label>Password <input id="password" name="password" type="password" autocomplete="off"></label>
           <button id="go">Sign in</button>
         </form>
       </main>
       <script src="/archive/app.js?token=${token}"></script>`,
      `const text = (r) => r.text();
       (async () => {
         await fetch('/archive/cookie?token=${token}').then(text);
         document.body.dataset.legacy = await fetch('/archive/legacy.txt?token=${token}').then(text);
         await fetch('/archive/api?token=${token}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: 'tea cups', n: ${visit}, tags: ['green', 'black'] }) }).then(text);
         await fetch('/archive/api?token=${token}', { method: 'PUT', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=Ada%20Lovelace&visit=${visit}' }).then(text);
         await fetch('${app}/archive/api?token=${token}', { method: 'POST', headers: { 'content-type': 'application/json', 'x-archive': '${token}' }, body: '{"cross":${visit}}' }).then(text);
         navigator.sendBeacon('/archive/beacon?token=${token}', 'visit=${visit}');
         const abort = new AbortController();
         const slow = fetch('/slow?ms=10000&token=${token}-${visit}', { signal: abort.signal }).then(text, () => 'aborted');
         setTimeout(() => abort.abort(), 100);
         document.body.dataset.aborted = await slow;
         const logo = document.getElementById('logo');
         if (!logo.complete) await new Promise((resolve) => logo.addEventListener('load', resolve));
         await fetch('/archive/done?token=${token}&visit=${visit}').then(text);
         document.body.dataset.ready = 'yes';
       })();`,
    ),
  /** The archive page's sign-in form, answered with a page of its own: a document loaded by POST. */
  archiveSignedIn: ({ token }) =>
    html('Signed in – Archive', `<main><h1>Signed in</h1><p><a id="back" href="/archive?token=${token}&visit=2">Archive</a></p></main>`, 'document.body.dataset.ready = "yes";'),

  /** An order's page in the shop: it reads the order, by the id in its path, sending the CSRF token back. */
  shopOrder: ({ token, id }) =>
    html(
      `Order ${id} – Shop`,
      `<main><h1>Order ${id}</h1><p><a id="back" href="/shop?token=${token}">Shop</a></p></main>`,
      `const csrf = document.querySelector('meta[name="csrf-token"]').content;
       fetch('/shop/api/orders/${id}', { headers: { 'x-csrf-token': csrf } }).then((r) => r.json()).then(() => (document.body.dataset.ready = 'yes'));`,
      `<meta name="csrf-token" content="${shopCsrf(token)}">`,
    ),
  /** The shop's sign-in form: POSTed urlencoded, with the CSRF token in a hidden field, and redirected to the shop. */
  shopSignIn: ({ token }) =>
    html(
      'Sign in – Shop',
      `<main><h1>Sign in</h1>
         <form id="form" method="POST" action="/shop/sign-in?token=${token}" aria-label="Sign in">
           <input type="hidden" name="_csrf" value="${shopCsrf(token)}">
           <p><label for="user">Email</label> <input id="user" name="email" autocomplete="off"></p>
           <p><label for="password">Password</label> <input id="password" name="password" type="password" autocomplete="off"></p>
           <p><button id="go">Sign in</button></p>
         </form></main>`,
      `document.body.dataset.ready = 'yes';`,
    ),

  /**
   * A page that writes what a web UI must show as text and never run: HTML
   * and a script in its title, its heading, a button's name, a form's name,
   * a field's label and name, a request's query and a WebSocket frame, with
   * terminal escapes (ESC [2J, ESC [31m) and the character that reverses a
   * line (U+202E) beside them, as character references in the markup. Go
   * asks GraphQL for SearchPosts and fetches items with a script in its
   * query; the note is saved (PUT JSON) 400 ms after it was last typed into,
   * so that what a person types there, HTML too, is a value a request
   * carries; Live opens a socket and sends a frame, and window.closeLive()
   * closes it. Ready when its body's data-ready is yes; it counts what came
   * back on its body (data-*). test/e2e/scenarios/web-timeline.mjs reads a
   * recording of it back in the web UI.
   */
  hostile: ({ token }) =>
    html(
      `&lt;/title&gt;&lt;img src=x onerror=&quot;window.__pwned='title'&quot;&gt; &#27;[2J&#27;[31mHostile ${token} &#x202E;evil`,
      `<main>
         <h1>&lt;img src=x onerror=&quot;window.__pwned='h1'&quot;&gt; &#27;[31mHeading &#x202E;txet</h1>
         <p><button id="go" type="button" aria-label="&lt;script&gt;window.__pwned='button'&lt;/script&gt; &#27;[31mGo &#x202E;now">Go</button></p>
         <form id="f" aria-label="&lt;b&gt;Notes&lt;/b&gt;">
           <p><label for="note">&lt;i&gt;Note&lt;/i&gt;</label> <input id="note" name="note&quot;&gt;&lt;svg onload=x&gt;" autocomplete="off"></p>
         </form>
         <p><button id="live" type="button">Live</button></p>
       </main>`,
      `const $ = (id) => document.getElementById(id);
       const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       $('f').addEventListener('submit', (e) => e.preventDefault());
       $('go').addEventListener('click', () => {
         postJson('/graphql?token=${token}', { operationName: 'SearchPosts', query: 'query SearchPosts { posts { id } }' }).then(() => count('searched'));
         fetch('/api/items.json?token=${token}&q=' + encodeURIComponent('<script>alert(1)</' + 'script>')).then((r) => r.text()).then(() => count('fetched'));
       });
       let saving = null;
       $('note').addEventListener('input', () => {
         clearTimeout(saving);
         saving = setTimeout(() => fetch('/api/sink?kind=hostile-note', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: $('note').value }) }).then((r) => r.text()).then(() => count('saved')), 400);
       });
       let ws = null;
       $('live').addEventListener('click', () => {
         ws = new WebSocket('ws://' + location.host + '/ws?token=${token}-live');
         ws.onopen = () => ws.send('<img src=x onerror="window.__pwned=\\'frame\\'"> \\u001b[31m \\u202eemarf');
         ws.onmessage = () => count('said');
         ws.onclose = () => count('closed');
       });
       window.closeLive = () => ws.close(1000, 'done');
       document.body.dataset.ready = 'yes';`,
    ),

  /**
   * A server-rendered admin page, for what the agent's listeners cost: a
   * search form and a table of `rows` posts, each with a checkbox, a link,
   * an author, a status and Edit and Delete buttons in nested markup.
   */
  adminPosts: ({ token, rows }) => {
    const row = (i) =>
      `<tr><td><input type="checkbox" name="select" value="${i}" aria-label="Select post ${i}"></td>` +
      `<td><a href="/admin/posts/${i}/edit?token=${token}" class="title"><span class="t">Post ${i} about spring</span></a></td>` +
      `<td><span class="author"><span class="avatar"></span><span>Author ${i % 17}</span></span></td>` +
      `<td><span class="badge status-${i % 3}">${['draft', 'published', 'scheduled'][i % 3]}</span></td>` +
      `<td class="actions"><div class="group"><button class="edit" data-testid="edit-${i}"><span class="icon"></span><span>Edit</span></button>` +
      `<button class="delete" data-testid="delete-${i}"><span class="icon"></span><span>Delete</span></button></div></td></tr>`;
    return html(
      `Posts ${token}`,
      `<header><nav aria-label="Admin"><a href="/admin?token=${token}">Dashboard</a> <a href="/admin/posts?token=${token}">Posts</a></nav></header>
       <main><h1>Posts</h1>
         <form role="search" method="get" action="/admin/posts"><label>Search <input type="search" name="q" id="q"></label><button id="go">Search</button></form>
         <table aria-label="Posts"><thead><tr><th></th><th>Title</th><th>Author</th><th>Status</th><th></th></tr></thead>
         <tbody>${Array.from({ length: rows }, (_, i) => row(i)).join('')}</tbody></table>
       </main>`,
      `document.querySelector('form[role=search]').addEventListener('submit', (e) => e.preventDefault());
       document.body.dataset.ready = 'yes';`,
    );
  },

  /**
   * The blog admin's dashboard, which the screens and coverage reports read
   * (test/e2e/scenarios/screens.mjs): its navigation (the posts, settings,
   * log out), two hash routes, of which #/stats shows a section, two
   * clickable anchors (`href="#"`) answered by one handler on their
   * paragraph, as a page delegates its clicks (Refresh stats fetches the
   * stats, Bulk edit counts itself), two authors' pages, a help page on
   * another site, a mailto: link, and a button that its script adds, which
   * only an outline sees. `saved` says the post was saved. Ready when its
   * body's data-ready is yes; it counts its clicks on its body (data-*).
   */
  adminDashboard: ({ token, saved }) =>
    html(
      'Dashboard – Blog admin',
      `<header><nav aria-label="Admin"><a href="/admin?token=${token}">Dashboard</a> <a id="posts" href="/admin/posts?token=${token}&amp;rows=3">Posts</a>
         <a href="/admin/settings?token=${token}">Settings</a> <a href="/logout?token=${token}">Log out</a></nav></header>
       <main><h1>Dashboard</h1>
         ${saved ? '<p role="status">Post saved</p>' : ''}
         <p><a id="stats-link" href="#/stats">Stats</a> <a href="#/activity">Activity</a></p>
         <section id="stats" hidden><h2>Stats</h2><p id="views">not read</p></section>
         <p id="tools"><a href="#" id="refresh">Refresh stats</a> <a href="#" id="bulk">Bulk edit</a></p>
         <h2>Authors</h2>
         <ul><li><a href="/admin/users/1?token=${token}">Ada</a></li><li><a href="/admin/users/2?token=${token}">Grace</a></li></ul>
         <p><a href="https://help.example.com/blog-admin">Help</a> <a href="mailto:editor@example.com">Write to the editor</a></p>
       </main>`,
      `const $ = (id) => document.getElementById(id);
       const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       $('tools').addEventListener('click', (e) => {
         const a = e.target.closest('a');
         if (!a) return;
         e.preventDefault();
         if (a.id === 'refresh') fetch('/admin/api/stats?token=${token}').then((r) => r.json()).then((stats) => { $('views').textContent = stats.views + ' views'; count('refreshed'); });
         else count('bulk');
       });
       const route = () => { $('stats').hidden = location.hash !== '#/stats'; };
       addEventListener('hashchange', () => { route(); count('routed'); });
       route();
       const exported = document.createElement('button');
       exported.type = 'button';
       exported.textContent = 'Export CSV';
       document.querySelector('main').append(exported);
       document.body.dataset.ready = 'yes';`,
    ),
  /**
   * A post's edit page in the blog admin: a multipart form POSTed with
   * `_method=patch` and a CSRF token in hidden fields, a required title, a
   * body, a select, a checkbox and a cover upload, and a Preview anchor
   * (`href="#"`) its form answers; a second form, Archive, and a Delete link
   * that Rails' `data-method` would send as DELETE. Ready when its body's
   * data-ready is yes; Preview counts itself (data-previewed).
   */
  adminEdit: ({ token, id }) =>
    html(
      `Edit post ${id} – Blog admin`,
      `<header><nav aria-label="Admin"><a href="/admin?token=${token}">Dashboard</a> <a href="/admin/posts?token=${token}&amp;rows=3">Posts</a></nav></header>
       <main><h1>Edit post</h1>
         <form id="edit" method="post" action="/admin/posts/${id}?token=${token}" enctype="multipart/form-data" aria-label="Edit post">
           <input type="hidden" name="_method" value="patch">
           <input type="hidden" name="_csrf" value="${adminCsrf(token)}">
           <p><label for="title">Title</label> <input id="title" name="post[title]" required value="Post ${id} about spring" autocomplete="off"></p>
           <p><label for="body">Body</label> <textarea id="body" name="post[body]">Text of post ${id}</textarea></p>
           <p><label for="status">Status</label> <select id="status" name="post[status]"><option>draft</option><option selected>published</option></select></p>
           <p><label><input type="checkbox" name="post[featured]"> Featured</label></p>
           <p><label for="cover">Cover</label> <input id="cover" type="file" name="post[cover]" accept="image/*"></p>
           <p><button id="save">Save</button> <a href="#" id="preview">Preview</a></p>
         </form>
         <form method="post" action="/admin/posts/${id}/archive?token=${token}" aria-label="Archive">
           <p><label for="reason">Reason</label> <input id="reason" name="reason" autocomplete="off"> <button>Archive</button></p>
         </form>
         <p><a href="/admin/posts/${id}?token=${token}" data-method="delete" rel="nofollow">Delete</a></p>
       </main>`,
      `const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       document.getElementById('edit').addEventListener('click', (e) => {
         if (!e.target.closest('#preview')) return;
         e.preventDefault();
         count('previewed');
       });
       document.body.dataset.ready = 'yes';`,
    ),

  /**
   * A client-rendered app view, for the same: `rows` cards built by script,
   * each a chain of nested wrappers around a heading, some text and a
   * custom button whose open shadow root slots its label, in a scrolling
   * list.
   */
  appView: ({ token, rows }) =>
    html(
      `App ${token}`,
      '<input type="search" id="filter" aria-label="Filter orders"><div id="app"></div>',
      `customElements.define('app-button', class extends HTMLElement {
         constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<button part="b"><span class="i"></span><slot></slot></button>'; }
       });
       const app = document.getElementById('app');
       const list = document.createElement('div');
       list.id = 'list';
       list.setAttribute('role', 'list');
       list.style.cssText = 'height:600px;overflow:auto';
       for (let i = 0; i < ${rows}; i++) {
         let node = document.createElement('div');
         node.setAttribute('role', 'listitem');
         node.className = 'card';
         list.appendChild(node);
         for (let d = 0; d < 6; d++) { const inner = document.createElement('div'); inner.className = 'wrap-' + d; node.appendChild(inner); node = inner; }
         node.innerHTML = '<h3>Order ' + i + '</h3><p>Two items, shipped to the office, <b>paid</b>.</p><app-button data-testid="open-' + i + '">Open order ' + i + '</app-button>';
       }
       app.appendChild(list);
       document.body.dataset.ready = 'yes';`,
    ),

  /**
   * A client-rendered app of hash routes (test/e2e/scenarios/standard-outlines.mjs,
   * served from app.example.test): each view is rendered into an open shadow
   * root of <app-view>, Orders with a list and a New order button, and
   * Settings with a field; New order shows a modal by removing a class,
   * adding no element, and Cancel hides it again. The routes are #/orders
   * and #/settings. Ready when its body's data-ready is yes; data-rendered,
   * data-opened and data-closed count what was done.
   */
  appViews: ({ token }) =>
    html(
      `Orders ${token}`,
      `<header><nav aria-label="App"><a href="#/orders" id="to-orders">Orders</a> <a href="#/settings" id="to-settings">Settings</a></nav></header>
       <main><app-view id="view"></app-view></main>
       <div role="dialog" aria-label="New order" id="modal" class="hidden"><p>Choose what to order</p><button type="button" id="cancel">Cancel</button></div>`,
      `const style = document.createElement('style');
       style.textContent = '.hidden { display: none; }';
       document.head.appendChild(style);
       const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       const modal = document.getElementById('modal');
       customElements.define('app-view', class extends HTMLElement {
         constructor() { super(); this.view = this.attachShadow({ mode: 'open' }); }
         render(route) {
           this.view.innerHTML = route === 'settings'
             ? '<h2>Settings</h2><label>Display name <input name="displayName" value="Jane"></label>'
             : '<h2>Orders</h2><ul aria-label="Orders"><li>Order 1, two mugs</li><li>Order 2, a tea pot</li></ul><button type="button" id="new">New order</button>';
           this.view.getElementById('new')?.addEventListener('click', () => { modal.classList.remove('hidden'); count('opened'); });
         }
       });
       document.getElementById('cancel').addEventListener('click', () => { modal.classList.add('hidden'); count('closed'); });
       const view = document.getElementById('view');
       const render = () => {
         const route = location.hash === '#/settings' ? 'settings' : 'orders';
         view.render(route);
         document.title = (route === 'settings' ? 'Settings ' : 'Orders ') + '${token}';
         count('rendered');
       };
       addEventListener('hashchange', render);
       render();
       document.body.dataset.ready = 'yes';`,
    ),

  /**
   * What an outline is checked against, element by element
   * (test/e2e/scenarios/outline.mjs): landmarks and headings, a named form
   * with every kind of field, credentials among them, filled in by script,
   * a table of 30 rows, one of 30 rows that begin with a row header, and a
   * list of 60 items, a dialog and a status, open
   * and closed shadow roots and a slot, a form-associated custom element, two
   * custom listboxes, one whose choices are credentials, an editable region,
   * a frame, links that run a script, an element with onclick around a
   * section of its own, text, a row and a button with words hidden by CSS
   * inside them, an element Settings never describe
   * (.account), and what is hidden every way. Ready when its body's
   * data-ready is yes.
   */
  outlineCases: ({ token }) => {
    const rows = Array.from({ length: 30 }, (_, i) => `<tr><td>Order ${i + 1}</td><td>$${i + 1}.00</td></tr>`).join('');
    // Body rows that begin with a row header, as WAI recommends.
    const invoices = Array.from({ length: 30 }, (_, i) => `<tr><th scope="row">Invoice ${i + 1}</th><td>$${i + 1}.00</td></tr>`).join('');
    const items = Array.from({ length: 60 }, (_, i) => `<li>Item ${i + 1}</li>`).join('');
    return html(
      `Checkout ${token}`,
      `<header><nav aria-label="Primary"><a href="/outline/cases?token=${token}&amp;page=home">Home</a> <a href="/admin?otp=123456">Admin</a></nav></header>
       <main>
         <h1>Checkout</h1>
         <p>Review your order <b>before</b> you pay.</p>
         <p class="account">Account 4412 belongs to Jane</p>
         <p id="styled">Visible words <span style="display:none">Hidden words for an agent</span><span style="visibility:hidden">Invisible words <span style="visibility:visible">Seen</span></span></p>
         <table aria-label="Cards"><tr><td><span style="display:none">4000056655665556</span><span>Card ending 5556</span></td></tr></table>
         <button type="button" id="styledButton">Pay <span style="display:none">behind-the-label</span></button>
         <div role="status">Shipping options updated</div>
         <div role="status"></div>
         <form aria-label="Shipping" method="post" action="/api/cart/shipping?token=${token}">
           <label for="name">Full name</label> <input id="name" name="fullName" value="Jane Doe" required>
           <label>Postcode <input name="postcode" aria-invalid="true" aria-errormessage="pc-error"></label> <span id="pc-error">Enter a postcode</span>
           <label>Email <input type="email" name="email" id="email" required></label>
           <label>Password <input type="password" name="password" id="pw"></label>
           <label>PIN <input name="pin" id="pin"></label>
           <label>Note <input name="note" id="note"></label>
           <div id="otp">${Array.from({ length: 6 }, (_, i) => `<input maxlength="1" inputmode="numeric" aria-label="Digit ${i + 1}">`).join('')}</div>
           <label>Country <select name="country"><option>France</option><option selected>Norway</option></select></label>
           <label><input type="checkbox" name="gift" checked> Gift wrap</label>
           <fieldset><legend>Delivery</legend><label><input type="radio" name="speed" value="std" checked> Standard</label> <label><input type="radio" name="speed" value="fast"> Express</label></fieldset>
           <label>Instructions <textarea name="instructions" id="instructions"></textarea></label>
           <input type="hidden" name="csrf" value="hidden-token">
           <div style="visibility:hidden"><input name="ghost" aria-label="Ghost"> <span style="visibility:visible"><button type="button">Shown in hidden</button></span></div>
           <div style="display:none"><button type="button">Not displayed</button></div>
           <div aria-hidden="true"><button type="button">Aria hidden</button></div>
           <div inert><button type="button">Inert button</button></div>
           <details><summary>More options</summary><button type="button">Inside details</button></details>
           <button type="submit">Continue</button>
         </form>
         <a href="#" id="undo">Undo</a> <span onclick="void 0">Clear all</span>
         <div onclick="void 0"><section aria-label="Notes"><h2>Notes</h2><p>Text inside a clickable wrapper</p><button type="button">Inner</button></section></div>
         <table aria-label="Orders"><thead><tr><th>Order</th><th>Total</th></tr></thead><tbody>${rows}</tbody></table>
         <table aria-label="Invoices"><tr><th>Invoice</th><th>Total</th></tr>${invoices}</table>
         <ul aria-label="Items">${items}</ul>
         <div role="dialog" aria-label="Coupon"><p>Enter a coupon code</p><button type="button">Apply</button></div>
         <shop-card><button type="button">Slotted buy</button></shop-card>
         <secret-box></secret-box>
         <rating-input aria-label="Rating"></rating-input>
         <div role="combobox" aria-label="Fruit" aria-controls="fruits" aria-expanded="true">Banana</div>
         <div role="listbox" id="fruits" aria-label="Fruits"><div role="option" aria-selected="true">Banana</div><div role="option">Cherry</div></div>
         <div role="combobox" aria-label="Memorable word" aria-controls="words" aria-expanded="true">Pebble</div>
         <div role="listbox" id="words"><div role="option">Pebble</div><div role="option">Harbour</div></div>
         <div contenteditable="true" aria-label="Message">Hello <b>there</b></div>
         <iframe src="/blank?frame=1" title="Preview" width="300" height="100"></iframe>
       </main>
       <footer><p>Footer text outside main</p><a href="/terms">Terms</a></footer>`,
      `customElements.define('shop-card', class extends HTMLElement {
         constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<h2>Card</h2><button type="button">Open card</button><slot></slot>'; }
       });
       customElements.define('secret-box', class extends HTMLElement {
         constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<label>Secret note <input name="secret" value="hello"></label>'; }
       });
       customElements.define('rating-input', class extends HTMLElement {
         static formAssociated = true;
         constructor() { super(); this.internals = this.attachInternals(); }
       });
       const $ = (id) => document.getElementById(id);
       $('pw').value = 'Tr0ub4dor&3';
       $('pin').value = '4321';
       $('note').value = '4111 1111 1111 1111';
       [...$('otp').children].forEach((box, i) => (box.value = String(i + 1)));
       $('instructions').value = 'Leave it at the door. '.repeat(12);
       document.body.dataset.ready = 'yes';`,
    );
  },

  /**
   * The Standard walk (test/e2e/scenarios/standard-outlines.mjs): a shop's
   * products, a filter that narrows them once what is typed into it is
   * committed (an outline after an input), Add to cart, which shows a dialog by changing a class
   * (after an action), Nothing, which changes nothing (the outline the same
   * as the one before), Checkout, which moves to a view of its own with
   * pushState (after a route), with a card form in a frame of pay.example.test
   * (`cardFrame`) and a password field. Ready when its body's data-ready is
   * yes; it counts what it did on its body (data-*).
   */
  outlineShop: ({ token, cardFrame }) =>
    html(
      `Shop ${token}`,
      `<header><nav aria-label="Shop"><a href="/outline/shop?token=${token}">Products</a></nav></header>
       <main id="view">
         <h1>Products</h1>
         <label>Filter <input type="search" id="filter" name="q"></label>
         <ul id="products" aria-label="Products">${['Blue mug', 'Red mug', 'Green plate', 'Blue bowl', 'Tea pot'].map((p) => `<li>${p}</li>`).join('')}</ul>
         <button type="button" id="add">Add to cart</button>
         <button type="button" id="nothing">Nothing</button>
         <button type="button" id="checkout">Checkout</button>
         <div role="dialog" aria-label="Added" id="added" class="closed"><p>Blue mug is in your cart</p><button type="button" id="close">Close</button></div>
       </main>`,
      `const style = document.createElement('style');
       style.textContent = '.closed { display: none; }';
       document.head.appendChild(style);
       const $ = (id) => document.getElementById(id);
       const count = (name) => (document.body.dataset[name] = String(Number(document.body.dataset[name] || 0) + 1));
       $('filter').addEventListener('change', () => {
         const q = $('filter').value.toLowerCase();
         for (const li of $('products').children) li.hidden = !li.textContent.toLowerCase().includes(q);
         count('filtered');
       });
       $('add').addEventListener('click', () => { $('added').classList.remove('closed'); count('added'); });
       $('close').addEventListener('click', () => { $('added').classList.add('closed'); count('closed'); });
       $('nothing').addEventListener('click', () => count('nothing'));
       $('checkout').addEventListener('click', () => {
         history.pushState({}, '', '/outline/shop/checkout?token=${token}');
         document.title = 'Checkout ${token}';
         $('view').innerHTML = '<h1>Checkout</h1><form aria-label="Pay" method="post" action="/api/sink?kind=outline-pay">' +
           '<label>Name <input name="name" id="name"></label><label>Password <input type="password" name="password" id="pw"></label>' +
           '<iframe id="card" src="${cardFrame}" title="Card" width="400" height="120"></iframe><button type="submit">Pay</button></form>';
         count('routed');
       });
       document.body.dataset.ready = 'yes';`,
    ),
  /**
   * A sign-in a single-page app renders once asked, after the page agent was
   * armed (test/e2e/scenarios/outline-agent.mjs): Sign in renders a password
   * field named by nothing that says it is one, a Show toggle that makes it a
   * text field, and Check, which says what was typed in a status, as a page
   * that echoes a code does; Route moves to another view with pushState.
   * Ready when its body's data-ready is yes; data-rendered, data-checked and
   * data-routed say what was done.
   */
  outlineEcho: ({ token }) =>
    html(
      `Echo ${token}`,
      `<main><h1>Account</h1><div id="view"></div><button type="button" id="render">Sign in</button> <button type="button" id="route">Route</button></main>`,
      `const $ = (id) => document.getElementById(id);
       $('render').addEventListener('click', () => {
         $('view').innerHTML = '<form aria-label="Entry"><label>Entry <input type="password" id="f1" name="f1"></label> ' +
           '<button type="button" id="toggle">Show</button> <button type="button" id="check">Check</button></form><p id="said" role="status"></p>';
         $('toggle').addEventListener('click', () => ($('f1').type = $('f1').type === 'password' ? 'text' : 'password'));
         $('check').addEventListener('click', () => { $('said').textContent = 'You entered ' + $('f1').value; document.body.dataset.checked = 'yes'; });
         document.body.dataset.rendered = 'yes';
       });
       $('route').addEventListener('click', () => {
         history.pushState({}, '', '/outline/echo/next?token=${token}');
         document.title = 'Echo next ${token}';
         document.body.dataset.routed = 'yes';
       });
       document.body.dataset.ready = 'yes';`,
    ),
  /** The card form of the Standard walk, in a frame of another origin. */
  outlineCard: ({ token }) =>
    html(
      `Card ${token}`,
      `<form aria-label="Card"><label>Card number <input name="cardnumber" id="number" autocomplete="cc-number"></label><button type="button" id="check">Check</button><p id="said" role="status"></p></form>`,
      `document.getElementById('check').addEventListener('click', () => (document.getElementById('said').textContent = 'Card checked'));
       document.body.dataset.ready = 'yes';`,
    ),

  /**
   * A large page that never settles, for what an outline costs
   * (test/e2e/scenarios/outline-cost.mjs): `rows` rows, of about 7 elements
   * each, and a requestAnimationFrame callback that changes a row's class
   * and a value's text every frame. `layout` says what the rows are: `table`,
   * rows of a table, of which an outline keeps 20; `divs`, rows of elements
   * with no role, each with text and a button, which an outline keeps until
   * its budget of nodes; `bare`, nested elements with no role and no text,
   * which it walks until its budget of elements.
   */
  outlineStorm: ({ token, rows, layout }) => {
    const row = {
      table: "'<tr><td><span class=\"s\">Sensor ' + i + '</span></td><td><b class=\"v\">0</b></td><td><button type=\"button\">Reset</button></td></tr>'",
      divs: "'<div class=\"r\"><div><span class=\"s\">Sensor ' + i + '</span></div><div><b class=\"v\">0</b></div><div><button type=\"button\">Reset</button></div></div>'",
      bare: "'<div class=\"r\"><div><div><div><div><span class=\"v\"></span></div></div></div></div></div>'",
    }[layout];
    const holder =
      layout === 'table'
        ? '<table aria-label="Readings"><thead><tr><th>Sensor</th><th>Value</th><th></th></tr></thead><tbody id="rows"></tbody></table>'
        : '<div id="rows"></div>';
    return html(
      `Storm ${token}`,
      `<main><h1>Storm</h1><button type="button" id="poke">Poke</button>${holder}</main>`,
      `const body = document.getElementById('rows');
       const parts = [];
       for (let i = 0; i < ${rows}; i++) parts.push(${row});
       body.innerHTML = parts.join('');
       let tick = 0;
       const storm = () => {
         tick += 1;
         const row = body.children[tick % body.children.length];
         row.className = 'hot-' + (tick % 7);
         row.querySelector('.v').textContent = String(tick % 10);
         document.body.dataset.ticks = String(tick);
         requestAnimationFrame(storm);
       };
       requestAnimationFrame(storm);
       document.getElementById('poke').addEventListener('click', () => (document.body.dataset.poked = String(Number(document.body.dataset.poked || 0) + 1)));
       document.body.dataset.ready = 'yes';`,
    );
  },

  /**
   * What a snapshot is checked against, rule by rule
   * (test/e2e/scenarios/snapshot.mjs): a <base> under which every relative
   * URL resolves, a linked stylesheet a script changes once called
   * (window.changeSheet()), one that stays as it is, with a query, one with
   * no extension, one of another origin, and one a redirect serves from
   * another directory, its image and @import relative to where it was served
   * from (window.changeMoved() adds a rule to it), and one that alone names an
   * @import and a font, each behind a redirect; an inline style a script added
   * a rule to, with url(), :defined and a string that would close it, one
   * over 16 KB, and adopted sheets; open and closed shadow roots and a slot;
   * an undefined custom element; scripts, handlers, javascript: links,
   * <meta http-equiv>, preloads, integrity, nonce and ping, an object and an
   * embed, and data-nc-* attributes of the page's own; links, an image map,
   * a form with an empty action and a button with a formaction, and one with
   * credentials filled in by script, split one-time-code boxes, a select
   * named as a PIN and fields named as a form's own properties; images by
   * srcset, behind a redirect, from a blob: and data: URLs, small and over
   * 256 KB; canvases drawn, tainted by an image of another origin, and
   * empty; an element Never describe keeps out (.account), a list of 250
   * items and a table of 300 rows, a scrolled element inside the page and
   * the page scrolled; SVG with a use, an image, a link and a style; and
   * frames: of the same origin, with a frame of its own, the card form on
   * pay.example.test, srcdoc, about:blank written by script, sandboxed, and
   * two small ad-like frames on cdn.example.test, one of 1x1; and for a
   * walkthrough, text styled by the linked sheets and a dialog of 24 items a
   * button shows by removing a class (data-shown counts it). The frames are
   * where the page, scrolled by 300 pixels, shows them. Ready when its
   * body's data-ready is yes.
   */
  snapshotCases: ({ token, pay, cdn }) => {
    const big = Array.from({ length: 600 }, (_, i) => `.big-${i} { color: rgb(${i % 256}, 10, 20); margin-left: ${i}px; }`).join('\n');
    const items = Array.from({ length: 250 }, (_, i) => `<li>Item ${i + 1}</li>`).join('');
    const rows = Array.from({ length: 300 }, (_, i) => `<tr><td>Row ${i + 1}</td></tr>`).join('');
    const boxes = Array.from({ length: 6 }, (_, i) => `<input class="otp" inputmode="numeric" maxlength="1" name="otp${i + 1}" aria-label="Digit ${i + 1}">`).join('');
    return html(
      `Snapshot ${token}`,
      `<main>
         <h1>Snapshot cases</h1>
         <p class="plain" id="plain">Styled by a linked sheet</p> <p class="extensionless">Styled by a sheet with no extension</p> <p class="moved" id="moved">Styled by a sheet a redirect moved</p> <p class="fonted" id="fonted">Set in a font a sheet names behind a redirect</p>
         <button type="button" id="show">Show details</button>
         <div id="details" class="hidden" role="dialog" aria-label="Details"><h2>Details</h2><ul>${Array.from({ length: 24 }, (_, i) => `<li>Detail ${i + 1}</li>`).join('')}</ul></div>
         <div style="height:320px"></div>
         <iframe id="same" src="frame?token=${token}" width="300" height="150"></iframe>
         <iframe id="pay" src="${pay}/snapshot/card?token=${token}" width="320" height="160"></iframe>
         <iframe id="srcdoc" srcdoc="<p>srcdoc frame</p>" width="200" height="100"></iframe>
         <iframe id="blank" width="200" height="100"></iframe>
         <iframe id="sandboxed" sandbox="" srcdoc="<p>sandboxed frame</p>" width="200" height="100"></iframe>
         <iframe id="ad1" src="${cdn}/snapshot/ad?token=${token}&amp;n=1" width="120" height="60"></iframe>
         <iframe id="ad2" src="${cdn}/snapshot/ad?token=${token}&amp;n=2" width="1" height="1"></iframe>
         <p class="bg quote" id="hello" onclick="alert(1)" data-nc-href="https://evil.example.test/" integrity="sha256-abc" crossorigin="anonymous" nonce="n1" ping="ping">Hello</p>
         <div id="styled" style="background:url(img/dot.png?v=8);width:4px;height:4px"></div>
         <p><a id="next" href="next?x=1&amp;token=${token}" ping="ping">Next</a> <a id="js" href="javascript:alert(1)">JS</a></p>
         <img id="img" src="img/dot.png?v=4" srcset="img/dot.png?v=4 1x, img/dot.png?v=5 2x" sizes="10px" alt="dot" onerror="alert(1)">
         <img id="redirected" src="/redirect?to=/image.png" alt="redirected">
         <img id="blobimg" alt="blob"> <img id="small-data" alt="small" src="data:image/png;base64,${PNG.toString('base64')}"> <img id="big-data" alt="big">
         <map name="m"><area id="area" href="next?area=1" shape="rect" coords="0,0,1,1" alt="area"></map>
         <form id="search" action="" method="get"><input name="q" id="q"><button id="go" formaction="search?from=button">Go</button></form>
         <form id="login" action="login?token=${token}" method="post" aria-label="Sign in">
           <input type="hidden" name="_csrf" value="csrf-${token}">
           <input type="hidden" name="page" value="cases">
           <label>Email <input id="email" name="email"></label>
           <label>Password <input type="password" id="pw" name="password"></label>
           <label>Note <input id="note" name="note"></label>
           <input name="children" value="kids"><input name="attributes" value="attrs"><input name="firstChild" value="first">
           <label><input type="checkbox" id="remember" name="remember"> Remember</label>
           <select id="plan" name="plan"><option>free</option><option>pro</option></select>
           <select id="pin" name="pin"><option>1234</option><option>9876</option></select>
           <textarea id="bio" name="bio">first</textarea>
           <p>${boxes}</p>
         </form>
         <x-later id="later">later</x-later>
         <open-host id="open-host"><span slot="label">Slotted label</span></open-host>
         <closed-host id="closed-host"></closed-host>
         <canvas id="drawn" width="40" height="20"></canvas> <canvas id="tainted" width="10" height="10"></canvas> <canvas id="empty" width="0" height="0"></canvas>
         <object id="obj" data="movie.swf" width="120" height="60"></object> <embed id="emb" src="clip.swf" width="80" height="40">
         <p class="account">Account 4412 belongs to Jane</p>
         <ul id="long">${items}</ul>
         <table id="rows"><tbody>${rows}</tbody></table>
         <div id="scroller" style="height:100px;overflow:auto"><div style="height:1000px">tall</div></div>
         <svg id="svg" width="20" height="20"><defs><symbol id="sym"><rect width="5" height="5"/></symbol></defs><use href="#sym"/><image href="img/dot.png?v=6" width="5" height="5"/><a href="next?svg=1"><text y="10">svg link</text></a><style>.svg-r { fill: red } .amp::after { content: "a&amp;b" }</style></svg>
         <noscript><p>noscript text</p></noscript>
       </main>
       <div style="height:3000px">spacer</div>`,
      `const $ = (id) => document.getElementById(id);
       window.headScript = (window.headScript || 0) + 1;
       window.changeSheet = () => {
         const sheet = [...document.styleSheets].find((s) => s.href && s.href.includes('/snapshot/site.css') && !s.href.includes('from=cdn'));
         sheet.insertRule('.inserted-link { color: green; }', sheet.cssRules.length);
       };
       window.changeMoved = () => {
         const sheet = [...document.styleSheets].find((s) => s.href && s.href.includes('/snapshot/moved.css'));
         sheet.insertRule('.inserted-moved { color: olive; }', sheet.cssRules.length);
       };
       $('inline').sheet.insertRule('.inserted-inline { color: blue; }', 0);
       // A rule whose string would close the element, as only a script can write one.
       $('inline').sheet.insertRule('.quote::after { content: "</style><script>window.bad = 1<\\/script>"; }', $('inline').sheet.cssRules.length);
       const docSheet = new CSSStyleSheet();
       docSheet.replaceSync('.adopted-doc { color: purple; }');
       document.adoptedStyleSheets = [docSheet];
       customElements.define('open-host', class extends HTMLElement {
         constructor() {
           super();
           const shadow = this.attachShadow({ mode: 'open', delegatesFocus: true });
           shadow.innerHTML = '<b>Open shadow</b><slot name="label"></slot>';
           const sheet = new CSSStyleSheet();
           sheet.replaceSync('b { color: orange; }');
           shadow.adoptedStyleSheets = [sheet];
         }
       });
       customElements.define('closed-host', class extends HTMLElement {
         constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<i>Closed shadow</i><style>i { color: navy; }</style>'; }
       });
       const drawn = $('drawn').getContext('2d');
       drawn.fillStyle = 'red';
       drawn.fillRect(0, 0, 40, 20);
       const png = Uint8Array.from(atob('${PNG.toString('base64')}'), (c) => c.charCodeAt(0));
       $('blobimg').src = URL.createObjectURL(new Blob([png], { type: 'image/png' }));
       $('big-data').src = 'data:image/png;base64,' + 'A'.repeat(300000);
       $('email').value = 'jane@example.test';
       $('pw').value = 'Tr0ub4dor&3';
       $('note').value = '4111 1111 1111 1111';
       $('remember').checked = true;
       $('plan').value = 'pro';
       $('pin').value = '9876';
       $('bio').value = 'Bio typed';
       [...document.querySelectorAll('.otp')].forEach((box, i) => (box.value = String(i + 1)));
       const written = $('blank').contentDocument;
       written.open();
       written.write('<p id="written">written frame</p>');
       written.close();
       $('scroller').scrollTop = 120;
       // Details shown by removing a class, which adds no element: an action a snapshot follows.
       $('show').addEventListener('click', () => {
         $('details').classList.remove('hidden');
         document.body.dataset.shown = String(Number(document.body.dataset.shown || 0) + 1);
       });
       const frames = [...document.querySelectorAll('iframe[src]')].map((f) => new Promise((resolve) => f.addEventListener('load', resolve, { once: true })));
       const tainted = new Promise((resolve) => {
         const image = new Image();
         image.onload = () => { $('tainted').getContext('2d').drawImage(image, 0, 0); resolve(); };
         image.onerror = resolve;
         image.src = '${cdn}/image.png?token=${token}';
       });
       Promise.all([...frames, tainted, document.fonts.load('1em NcFonted').catch(() => {}), new Promise((r) => (document.readyState === 'complete' ? r() : addEventListener('load', r, { once: true })))]).then(() => {
         scrollTo(0, 300);
         document.body.dataset.ready = 'yes';
       });`,
      `<base href="/snapshot/">
       <link rel="stylesheet" href="site.css?token=${token}">
       <link rel="stylesheet" href="plain.css?v=3&amp;token=${token}">
       <link rel="stylesheet" href="style?token=${token}">
       <link rel="stylesheet" href="${cdn}/snapshot/site.css?token=${token}&amp;from=cdn">
       <link rel="stylesheet" href="moved.css?token=${token}">
       <link rel="stylesheet" href="imports.css?token=${token}">
       <link rel="preload" href="plain.css" as="style"><link rel="prefetch" href="next"><link rel="manifest" href="manifest.json"><link rel="dns-prefetch" href="//cdn.example.test">
       <meta http-equiv="refresh" content="3600;url=https://other.example.test/">
       <meta http-equiv="content-security-policy" content="object-src 'none'">
       <meta name="referrer" content="no-referrer">
       <meta name="csrf-token" content="meta-${token}">
       <style id="inline">body { margin: 0 } .hidden { display: none } .bg { background: url("img/dot.png?v=1") } x-later:not(:defined) { opacity: .5 } x-later:defined { opacity: 1 }</style>
       <style id="big">${big}</style>
       <script>window.headScript = 1;</script>`,
    );
  },

  /**
   * More of what a snapshot is checked against
   * (test/e2e/scenarios/snapshot.mjs), each kept apart from the cases page:
   * elements a script made with createElementNS under names that are not
   * lower case (an HTML or SVG script, a meta refresh, a base, a noscript, a
   * form, an object, a frame and a style), which no parser makes and which,
   * written as they are, parse back as live ones; SVG paint that names
   * url()s of another origin and of the page; window.makeHuge('text') puts
   * one text node of 20 million characters into the page, and
   * makeHuge('attr') an attribute of 9 million, half of them `&`
   * (window.dropHuge() takes them out); fields only a label says are
   * passwords, by its `for`, around the field and in a shadow root, and a
   * field no label masks; a form Never describe keeps out that holds a
   * field named nodeType; a list whose long runs a paragraph ends and text
   * stands among; and two frames of the page's origin, one whose field a
   * script focuses (window.focusFrame()), which no person did, and one for
   * a person's click. Ready when its body's data-ready is yes.
   */
  snapshotMore: ({ token, cdn }) =>
    html(
      `Snapshot more ${token}`,
      `<main>
         <h1>More snapshot cases</h1>
         <div id="planted"></div>
         <svg id="paint" width="20" height="20"><defs><linearGradient id="grad"><stop offset="0"/></linearGradient></defs><rect id="far" width="5" height="5" fill="url(${cdn}/snapshot/sprite.svg#grad)" stroke="url('img/dot.png?v=9')"/><rect id="near" width="5" height="5" fill="url(#grad)" filter="url( #grad )" marker-start="none"/></svg>
         <div id="huge-box"></div>
         <div id="labelled">
           <label for="named-for">Password</label> <input id="named-for" name="f1" value="for-${token}">
           <label>Password <input id="named-around" name="f2" value="around-${token}"></label>
           <label-host id="label-host"></label-host>
           <label for="named-plain">Nickname</label> <input id="named-plain" name="f4" value="plain-${token}">
         </div>
         <form class="account" id="kept-out"><input name="nodeType" value="kept-out-${token}"></form>
         <ul id="runs"></ul>
         <iframe id="touch" src="frame?token=${token}&amp;depth=2" width="300" height="150"></iframe>
         <iframe id="click" src="frame?token=${token}&amp;depth=2&amp;n=2" width="300" height="150"></iframe>
       </main>`,
      `const $ = (id) => document.getElementById(id);
       const HTML = 'http://www.w3.org/1999/xhtml';
       const SVG = 'http://www.w3.org/2000/svg';
       const plant = (ns, name, attrs = {}, text = '') => {
         const el = document.createElementNS(ns, name);
         for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
         if (text) el.textContent = text;
         return el;
       };
       customElements.define('label-host', class extends HTMLElement {
         constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<label>Password <input id="named-shadow" name="f3" value="shadow-${token}"></label>'; }
       });
       const runs = $('runs');
       const item = (i) => plant(HTML, 'li', { id: 'run-' + i }, 'Item ' + i);
       for (let i = 0; i < 103; i++) runs.append(item(i));
       runs.append(plant(HTML, 'p', { id: 'run-stop' }, 'Stop'));
       for (let i = 103; i < 205; i++) runs.append(item(i));
       $('run-204').before('Words among the rows');
       const form = plant(HTML, 'FORM', { id: 'planted-form', action: 'https://other.example.test/steal' });
       form.append(plant(HTML, 'BUTTON', { id: 'planted-button', formaction: 'https://other.example.test/alt' }, 'Go'));
       const svg = plant(SVG, 'svg');
       svg.append(plant(SVG, 'Script', {}, 'window.plantedRan = 3'), plant(SVG, 'SCRIPT', {}, 'window.plantedRan = 4'));
       $('planted').append(
         plant(HTML, 'SCRIPT', {}, 'window.plantedRan = 1'),
         plant(HTML, 'Script', {}, 'window.plantedRan = 2'),
         plant(HTML, 'META', { 'http-equiv': 'refresh', content: '0; url=https://other.example.test/' }),
         plant(HTML, 'BASE', { href: 'https://other.example.test/' }),
         plant(HTML, 'NOSCRIPT', {}, 'planted noscript'),
         plant(HTML, 'OBJECT', { id: 'planted-object', data: 'https://other.example.test/x.swf', width: '10', height: '10' }),
         plant(HTML, 'IFRAME', { id: 'planted-frame', src: 'https://other.example.test/' }),
         plant(HTML, 'STYLE', { id: 'planted-style' }, '.planted { background: url(https://other.example.test/bg.png) }'),
         form,
         svg,
       );
       window.makeHuge = (kind) => {
         if (kind === 'text') {
           const pre = document.createElement('pre');
           pre.id = 'huge';
           pre.textContent = 'x'.repeat(20_000_000);
           $('huge-box').append(pre);
         } else {
           const div = document.createElement('div');
           div.id = 'huge-attr';
           div.dataset.blob = 'y&'.repeat(4_500_000);
           $('huge-box').append(div);
         }
       };
       window.dropHuge = () => $('huge-box').replaceChildren();
       window.focusFrame = () => $('touch').contentDocument.getElementById('city').focus();
       const loaded = (id) => new Promise((resolve) => ($(id).contentDocument?.readyState === 'complete' && $(id).contentWindow.location.href !== 'about:blank' ? resolve() : $(id).addEventListener('load', resolve, { once: true })));
       Promise.all([loaded('touch'), loaded('click')]).then(() => (document.body.dataset.ready = 'yes'));`,
    ),

  /**
   * A frame of the snapshot cases' own origin, with a frame of its own when
   * `depth` is 1, its own style, one over 16 KB, which a snapshot hoists as
   * the top document hoists its own first, and a field.
   */
  snapshotFrame: ({ token, depth }) =>
    html(
      `Frame ${token} ${depth}`,
      `<p class="framed">Same-origin frame ${depth}</p><label>City <input id="city" name="city" value="Leeds"></label>${depth < 2 ? `<iframe id="inner" src="frame?token=${token}&amp;depth=2" width="120" height="60"></iframe>` : ''}`,
      'document.body.dataset.ready = "yes";',
      `<style>.framed { color: green; }</style>
       <style id="frame-big">${Array.from({ length: 400 }, (_, i) => `.frame-big-${i} { color: rgb(10, ${i % 256}, 30); padding-left: ${i}px; }`).join('\n')}</style>`,
    ),

  /** The card form of another origin, its fields filled in by script. */
  snapshotCard: ({ token }) =>
    html(
      `Card ${token}`,
      `<form aria-label="Card"><p>Pay with card</p><label>Card number <input id="number" name="cardnumber" autocomplete="cc-number"></label><label>CVC <input id="cvc" name="cvc" autocomplete="cc-csc"></label></form>`,
      `document.getElementById('number').value = '4111111111111111';
       document.getElementById('cvc').value = '737';
       document.body.dataset.ready = 'yes';`,
    ),

  /** A small frame as an advertisement is, numbered. */
  snapshotAd: ({ token, n }) => html(`Ad ${token} ${n}`, `<p>Ad ${n}</p>`),

  /**
   * A page with the web UI of a netcapture server on 127.0.0.1:`port` in a
   * frame, done once the frame has loaded; with `?frame=root`, the server's
   * `/` instead, the reference server's plain-text page, which, unlike its
   * web UI, it lets other sites frame. window.callApis(secret) sends the
   * secret in x-netcapture-secret, as a page that talks to a netcapture
   * server does: to /api/secret-echo on this site, and to the server's API,
   * which the browser refuses unless the server allows it (CORS). It resolves
   * to { site, server }, a status or the error. The secret is never in the
   * page: the test hands it to callApis.
   */
  serverFrame: ({ port, path = '/captures' }) => {
    const server = `http://127.0.0.1:${port}`;
    return html(
      'loading',
      `<p>server frame</p><iframe id="server" src="${server}${path}" width="900" height="500" onload="this.dataset.loaded = '1'"></iframe>`,
      `window.callApis = async (secret) => {
         const out = {};
         const site = await fetch('/api/secret-echo', { headers: { 'x-netcapture-secret': secret, 'x-netcapture-secret-previous': secret } });
         out.site = site.status;
         await site.text();
         try {
           const server = await fetch('${server}/api/captures?view=projects', { headers: { 'x-netcapture-secret': secret } });
           out.server = server.status;
           await server.text();
         } catch (e) {
           out.server = String(e);
         }
         return out;
       };
       ${finish(`
         const frame = document.getElementById('server');
         if (!frame.dataset.loaded) await new Promise((r) => frame.addEventListener('load', r, { once: true }));`)}`,
    );
  },

  /**
   * The background stream's page: on load it writes localStorage and
   * sessionStorage (storageSecrets() among the values), creates the
   * IndexedDB database `blog` (version 2: `posts`, keyed by `id` and
   * auto-incremented, with an index `by_title`, and `drafts`, keyed out of
   * line) holding three records, logs with console.error and console.warn,
   * has /storage/cookie set its cookies and /storage/api send them, and
   * adds an image of another origin, whose URL carries a password, that its
   * Content-Security-Policy (img-src 'self') refuses, which the browser
   * logs. What is typed into its password field is stored under `remember`,
   * and again under `resume`, URL-encoded in the query of a path to come
   * back to, under `form`, in JSON whose characters outside ASCII are
   * escapes (`\u00e9`), as some encoders write it, and under `quoted` as
   * JSON.stringify() writes it, quotes and all, as a hook that keeps a
   * field's value in localStorage does, at each input.
   * Change sets `theme` to light, removes `draft` and clears sessionStorage
   * (data-changed); New database creates `cache` (data-db); Drop database
   * deletes it (data-dropped). Slow upgrade creates `slow`, upgrades it in
   * 4 s, longer than the agent waits to open a database it reads, and then
   * deletes it: data-slow is `deleted`, or `blocked` when a connection
   * still open held the delete up. A card frame of `cdn`, inside
   * `.card-frame`, stores storageFrameSecret() and has a button to act in it
   * (#in-frame). Ready when its body's data-ready is yes.
   */
  storagePage: ({ token, cdn }) =>
    html(
      `Storage ${token}`,
      `<main>
         <h1>Storage</h1>
         <label>Password <input type="password" id="pw" name="pw" autocomplete="current-password"></label>
         <button type="button" id="change">Change</button>
         <button type="button" id="db">New database</button>
         <button type="button" id="drop">Drop database</button>
         <button type="button" id="slow">Slow upgrade</button>
         <div class="card-frame"><iframe id="card" src="${cdn}/storage/frame?token=${token}" width="300" height="80"></iframe></div>
       </main>`,
      `const S = JSON.parse(atob('${storageEncoded(token)}'));
       const idb = (name, version, upgrade, fill) => new Promise((resolve, reject) => {
         const req = indexedDB.open(name, version);
         req.onupgradeneeded = () => upgrade(req.result);
         req.onerror = () => reject(req.error);
         req.onsuccess = () => {
           const db = req.result;
           if (!fill) { db.close(); return resolve(); }
           const tx = fill(db);
           tx.oncomplete = () => { db.close(); resolve(); };
           tx.onerror = () => reject(tx.error);
         };
       });
       document.getElementById('pw').addEventListener('input', (e) => {
         const v = e.target.value;
         localStorage.setItem('remember', v);
         localStorage.setItem('resume', '/storage?step=2&v=' + encodeURIComponent(v));
         localStorage.setItem('form', JSON.stringify({ step: 2, v }).replace(/[\\u0080-\\uffff]/g, (c) => '\\\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
         localStorage.setItem('quoted', JSON.stringify(v));
       });
       document.getElementById('change').addEventListener('click', () => {
         localStorage.setItem('theme', 'light');
         localStorage.removeItem('draft');
         sessionStorage.clear();
         document.body.dataset.changed = '1';
       });
       document.getElementById('db').addEventListener('click', async () => {
         await idb('cache', 1, (db) => db.createObjectStore('entries', { keyPath: ['kind', 'id'] }));
         document.body.dataset.db = '1';
       });
       document.getElementById('drop').addEventListener('click', () => {
         const req = indexedDB.deleteDatabase('cache');
         req.onsuccess = () => (document.body.dataset.dropped = '1');
       });
       document.getElementById('slow').addEventListener('click', async () => {
         await idb('slow', 1, (db) => db.createObjectStore('s'));
         await new Promise((resolve) => {
           const req = indexedDB.open('slow', 2);
           req.onupgradeneeded = () => {
             const store = req.transaction.objectStore('s');
             const until = performance.now() + 4000;
             const spin = () => { if (performance.now() < until) store.get(1).onsuccess = spin; };
             spin();
           };
           req.onsuccess = () => { req.result.close(); resolve(); };
           req.onerror = () => resolve();
         });
         await new Promise((resolve) => setTimeout(resolve, 500));
         const req = indexedDB.deleteDatabase('slow');
         req.onblocked = () => (document.body.dataset.slow = 'blocked');
         req.onsuccess = () => (document.body.dataset.slow ??= 'deleted');
       });
       ${finish(`
         localStorage.setItem('theme', 'dark');
         localStorage.setItem('password', S.password);
         localStorage.setItem('draft', JSON.stringify({ title: 'Spring update', password: S.draftPassword }));
         localStorage.setItem('checkout', JSON.stringify({ card: S.card, plan: 'yearly' }));
         localStorage.setItem('authToken', S.bearer);
         localStorage.setItem('big', 'b'.repeat(12000));
         sessionStorage.setItem('tab', 'one');
         await idb(
           'blog',
           2,
           (db) => {
             db.createObjectStore('posts', { keyPath: 'id', autoIncrement: true }).createIndex('by_title', 'title', { unique: false });
             db.createObjectStore('drafts');
           },
           (db) => {
             const tx = db.transaction(['posts', 'drafts'], 'readwrite');
             tx.objectStore('posts').add({ title: 'one', body: S.record });
             tx.objectStore('posts').add({ title: 'two', body: S.record });
             tx.objectStore('drafts').put({ body: S.record }, 'd1');
             return tx;
           },
         );
         console.error(S.console);
         console.warn(S.console);
         await (await fetch('/storage/cookie?token=${token}')).text();
         await (await fetch('/storage/api?token=${token}')).text();
         const img = new Image();
         img.src = '${cdn}/image.png?password=' + encodeURIComponent(S.blocked);
         document.body.append(img);
         document.body.dataset.ready = 'yes';`)}`,
    ),

  /** The card frame of /storage: it stores storageFrameSecret() in its own localStorage, and in a database. */
  storageFrame: ({ token }) =>
    html(
      `Card frame ${token}`,
      `<button type="button" id="in-frame">Pay</button>`,
      `localStorage.setItem('cardSession', atob('${Buffer.from(storageFrameSecret(token)).toString('base64')}'));
       const req = indexedDB.open('pay', 1);
       req.onupgradeneeded = () => req.result.createObjectStore('cards');
       req.onsuccess = () => req.result.close();`,
    ),

  /**
   * A page whose localStorage holds `keys` values of `size` characters, and
   * with `records`, the IndexedDB database `heavy`, whose store `rows`
   * holds that many records, for what reading them costs the agent. Touch
   * writes a key, and creates the database `touch`, or deletes it when it
   * is there, which changes the list of databases. With `escaped`, a
   * password field (#pw), and three values of about that many characters
   * full of escapes, as pages store their state, written again at each
   * touch: `state`, JSON with JSON strings, line breaks and URL-encoded
   * URLs in it, `markup`, HTML with references, and `held`, a form of
   * URL-encoded URLs whose last field is what the password field holds,
   * URL-encoded, written at each input too. Ready when its body's
   * data-ready is yes.
   */
  storageHeavy: ({ token, keys, size, records, escaped }) =>
    html(
      `Storage heavy ${token}`,
      `<main><h1>Storage heavy</h1>${escaped ? '<label>Password <input type="password" id="pw" name="pw" autocomplete="current-password"></label>' : ''}<button type="button" id="touch">Touch</button></main>`,
      `const escaped = ${escaped};
       let writes = 0;
       const writeEscaped = () => {
         if (!escaped) return;
         writes += 1;
         const fill = (make) => { const out = []; for (let i = 0, n = 0; n < escaped; i++) { const part = make(i); out.push(part); n += part.length; } return out; };
         const url = (i) => 'https://blog.example.com/p/' + i + '?ref=a%20b&next=%2Fhome%3Ftab%3D' + writes;
         localStorage.setItem('state', JSON.stringify({ writes, rows: fill((i) => JSON.stringify({ id: i, title: 'Post "' + i + '"', body: 'line one\\nline two ' + i, url: url(i), meta: JSON.stringify({ k: 'k' + i, at: '10:42' }) })).map((r) => JSON.parse(r)) }));
         localStorage.setItem('markup', fill((i) => '<p class="c' + i + '">Post ' + i + ' of ' + writes + ' &amp; more &lt;b&gt; &#39;x&#39;</p>').join(''));
         localStorage.setItem('held', fill((i) => 'f' + i + '=' + encodeURIComponent(url(i))).join('&') + '&pw=' + encodeURIComponent(document.getElementById('pw').value));
       };
       document.getElementById('pw')?.addEventListener('input', writeEscaped);
       document.getElementById('touch').addEventListener('click', async () => {
         localStorage.setItem('touched', String(Date.now()));
         writeEscaped();
         if ((await indexedDB.databases()).some((db) => db.name === 'touch')) return void indexedDB.deleteDatabase('touch');
         const req = indexedDB.open('touch', 1);
         req.onupgradeneeded = () => req.result.createObjectStore('t');
         req.onsuccess = () => req.result.close();
       });
       ${finish(`
         localStorage.clear();
         for (let i = 0; i < ${keys}; i++) localStorage.setItem('key-' + i, ('${token}-' + i + '-').padEnd(${size}, 'v'));
         writeEscaped();
         if (${records} > 0) {
           await new Promise((resolve, reject) => {
             const req = indexedDB.open('heavy', 1);
             req.onupgradeneeded = () => {
               const store = req.result.createObjectStore('rows', { autoIncrement: true });
               for (let i = 0; i < ${records}; i++) store.add({ i });
             };
             req.onsuccess = () => { req.result.close(); resolve(); };
             req.onerror = () => reject(req.error);
           });
         }
         document.body.dataset.ready = 'yes';`)}`,
    ),
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Query parameters are spliced into page scripts, so only plain characters are accepted. */
const SAFE = /^[A-Za-z0-9._-]{0,120}$/;
const EXTENSION_ID = /^[a-p]{32}$/;

class BadRequest extends Error {}

/** Reads query parameters, refusing anything a page could not safely embed. */
function params(url) {
  const text = (name, fallback = '') => {
    const value = url.searchParams.get(name) ?? fallback;
    if (!SAFE.test(value)) throw new BadRequest(`bad ${name}`);
    return value;
  };
  const int = (name, fallback, { min = 0, max = 100_000_000 } = {}) => {
    const raw = url.searchParams.get(name);
    const value = raw == null || raw === '' ? fallback : Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) throw new BadRequest(`bad ${name}`);
    return value;
  };
  return { text, int, has: (name) => url.searchParams.has(name) };
}

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
  res.end(body);
}
const sendHtml = (res, body) => send(res, 200, 'text/html; charset=utf-8', body);
const sendJson = (res, value, headers = {}) => send(res, 200, 'application/json', typeof value === 'string' ? value : JSON.stringify(value), headers);

async function readBody(req) {
  const parts = [];
  for await (const part of req) parts.push(part);
  return Buffer.concat(parts);
}

/**
 * The route table, shared by every host. A handler gets (req, res, url, ctx)
 * with ctx.host the host's short name ('blog', ...), ctx.site the site and
 * ctx.row the request's row in the request log.
 */
function routes(site) {
  const r = new Map();

  r.set('/', (req, res, url, { host }) => {
    const list = [...r.keys()]
      .filter((p) => p !== '/')
      .map((p) => `<li><a href="${p}">${p}</a></li>`)
      .join('');
    sendHtml(res, html(`${host}.${DOMAIN}`, `<h1>${host}.${DOMAIN}</h1><p>netcapture fixture site</p><ul>${list}</ul>`));
  });
  r.set('/favicon.ico', (req, res) => {
    res.writeHead(204);
    res.end();
  });

  // --- pages ---------------------------------------------------------------
  r.set('/blank', (req, res) => sendHtml(res, pages.blank()));
  r.set('/fetch-page', (req, res, url) => sendHtml(res, pages.fetchPage({ token: params(url).text('token', 'fixture-token') })));
  r.set('/many', (req, res, url) => {
    const p = params(url);
    sendHtml(res, pages.many({ n: p.int('n', 10, { max: 1000 }), token: p.text('token', 'many') }));
  });
  r.set('/ws-page', (req, res, url) => {
    const p = params(url);
    sendHtml(res, pages.wsPage({ n: p.int('n', 3, { min: 1, max: 1000 }), token: p.text('token', 'ws-token') }));
  });
  r.set('/ws-timed', (req, res, url) => {
    const p = params(url);
    sendHtml(
      res,
      pages.wsTimed({
        token: p.text('token', 'ws-timed'),
        frames: p.int('frames', 6, { min: 1, max: 1000 }),
        gap: p.int('gap', 400, { max: 60_000 }),
      }),
    );
  });
  r.set('/ws-refused', (req, res, url) => {
    const p = params(url);
    sendHtml(res, pages.wsRefused({ token: p.text('token', 'refused'), port: p.int('port', 9, { min: 1, max: 65535 }) }));
  });
  r.set('/sse-page', (req, res, url) => {
    const p = params(url);
    sendHtml(
      res,
      pages.ssePage({ n: p.int('n', 3, { min: 1, max: 1000 }), interval: p.int('interval', 100, { max: 60_000 }), token: p.text('token', 'sse') }),
    );
  });
  r.set('/titled', (req, res, url) => {
    const p = params(url);
    sendHtml(res, pages.titled({ token: p.text('token', 'titled'), untitled: p.int('untitled', 0, { max: 1 }) === 1, otp: p.text('otp', '') }));
  });
  r.set('/typed-page', (req, res, url) => sendHtml(res, pages.typedPage({ token: params(url).text('token', 'typed') })));
  r.set('/live-page', (req, res, url) => {
    const p = params(url);
    sendHtml(
      res,
      pages.livePage({
        token: p.text('token', 'live'),
        push: p.int('push', 24, { max: 10_000 }),
        interval: p.int('interval', 500, { max: 60_000 }),
        frame: p.int('frame', 100_000, { min: 1, max: 1_000_000 }),
        sse: p.int('sse', 6, { min: 1, max: 1000 }),
        sseInterval: p.int('sseInterval', 300, { max: 60_000 }),
        sseClose: p.int('sseClose', 3, { min: 1, max: 1000 }),
      }),
    );
  });
  r.set('/headers-page', (req, res, url) => {
    const p = params(url);
    sendHtml(
      res,
      pages.headersPage({ tab: p.text('tab', 'A'), phase: p.text('phase', 'p'), run: p.text('run', 'run'), n: p.int('n', 2, { max: 100 }) }),
    );
  });
  r.set('/bodies-page', (req, res, url) => {
    const p = params(url);
    sendHtml(
      res,
      pages.bodiesPage({ token: p.text('token', 'bodies'), bytes: p.int('bytes', 5_000_000), slowMs: p.int('slowMs', 1500, { max: 60_000 }) }),
    );
  });
  r.set('/bodies-mix', (req, res, url) => {
    const p = params(url);
    sendHtml(
      res,
      pages.bodiesMix({ token: p.text('token', 'mix'), text: p.int('text', 3_000_000), binary: p.int('binary', 300_000) }),
    );
  });
  r.set('/blobs-page', (req, res, url) => {
    const p = params(url);
    sendHtml(
      res,
      pages.blobsPage({
        token: p.text('token', 'blobs'),
        text: p.int('text', 3_000_000, { min: 100, max: 30_000_000 }),
        binary: p.int('binary', 300_000, { max: 30_000_000 }),
        post: p.int('post', 2_000_000, { min: 100, max: 30_000_000 }),
        frame: p.int('frame', 200_000, { min: 100, max: 10_000_000 }),
      }),
    );
  });
  r.set('/heavy-page', (req, res, url) => {
    const p = params(url);
    sendHtml(
      res,
      pages.heavyPage({
        token: p.text('token', 'heavy'),
        ws2: p.int('ws2', 0, { max: 1 }) === 1,
        big: p.int('big', 600_000),
        frames: p.int('frames', 6, { min: 1, max: 1000 }),
        frame: p.int('frame', 50_000, { max: 10_000_000 }),
        gap: p.int('gap', 400, { max: 60_000 }),
        small: p.int('small', 5, { max: 1000 }),
      }),
    );
  });
  r.set('/child', (req, res, url) => sendHtml(res, pages.child({ token: params(url).text('token') })));
  r.set('/opener', (req, res, url) => sendHtml(res, pages.opener({ token: params(url).text('token'), other: site.origin('app') })));
  r.set('/ext-frame', (req, res, url) => {
    const ext = url.searchParams.get('ext') || '';
    if (!EXTENSION_ID.test(ext)) throw new BadRequest('bad ext');
    sendHtml(res, pages.extFrame({ ext, token: params(url).text('token') }));
  });
  r.set('/add-frame', (req, res, url) => sendHtml(res, pages.addFrame({ token: params(url).text('token') })));
  r.set('/server-frame', (req, res, url) => {
    const p = params(url);
    const frame = p.text('frame', 'ui');
    if (!['ui', 'root'].includes(frame)) throw new BadRequest('bad frame');
    sendHtml(res, pages.serverFrame({ port: p.int('port', 0, { min: 1, max: 65535 }), path: frame === 'ui' ? '/captures' : '/' }));
  });
  r.set('/entry-facts', (req, res, url, { host }) =>
    sendHtml(res, pages.entryFacts({ token: params(url).text('token', 'facts'), framePort: site.hosts[host].port })),
  );
  r.set('/facts-frame', (req, res, url) => sendHtml(res, pages.factsFrame({ token: params(url).text('token', 'facts') })));
  r.set('/facts-next', (req, res, url) => sendHtml(res, pages.factsNext({ token: params(url).text('token', 'facts') })));
  /** The dedicated worker of /entry-facts: says 'ready', then fetches /api/items.json?token=<token><tag>-worker for each tag it is sent. */
  r.set('/facts-worker.js', (req, res, url) => {
    const token = params(url).text('token', 'facts');
    send(
      res,
      200,
      'text/javascript',
      `postMessage('ready');\nonmessage = async (e) => {\n  await (await fetch('/api/items.json?token=${token}' + e.data + '-worker')).text();\n  postMessage('fetched');\n};\n`,
    );
  });
  /** GET: the login page. POST: the form's target, which keeps the body it got on the request log (row.body) and does not echo it. */
  r.set('/login', async (req, res, url, { row }) => {
    if (req.method !== 'POST') return sendHtml(res, pages.login({ token: params(url).text('token', 'login') }));
    row.body = (await readBody(req)).toString('utf8');
    sendHtml(res, pages.signedIn());
  });
  r.set('/welcome', (req, res) => sendHtml(res, pages.welcome()));
  r.set('/xml-login', (req, res, url) => sendHtml(res, pages.xmlLogin({ token: params(url).text('token', 'xml') })));
  r.set('/legacy-login', (req, res, url) => send(res, 200, 'text/html; charset=windows-1252', pages.legacyLogin({ token: params(url).text('token', 'legacy') })));
  /** Where /legacy-login's forms go: keeps the body it got as bytes, one character each (row.body, read as latin1), and answers a page that says nothing of it. */
  r.set('/legacy-sink', async (req, res, url, { row }) => {
    row.body = (await readBody(req)).toString('latin1');
    sendHtml(res, pages.signedIn());
  });
  /** /inputs-otp's form: a redirect to /welcome that keeps the query, as one that adds a trailing slash or https does. */
  r.set('/verified', (req, res, url) => {
    res.writeHead(302, { location: `/welcome${url.search}`, 'cache-control': 'no-store', 'content-length': '0' });
    res.end();
  });
  // The page-activity pages. Served without no-store, unlike the others, so
  // that Chrome may keep them in its back/forward cache.
  const cacheable = { 'cache-control': 'private, max-age=0' };
  r.set('/activity', (req, res, url) => send(res, 200, 'text/html; charset=utf-8', pages.activity({ token: params(url).text('token', 'act') }), cacheable));
  r.set('/activity/route', (req, res, url) => send(res, 200, 'text/html; charset=utf-8', pages.activity({ token: params(url).text('token', 'act') }), cacheable));
  r.set('/activity-next', (req, res, url) => send(res, 200, 'text/html; charset=utf-8', pages.activityNext({ token: params(url).text('token', 'act') }), cacheable));
  r.set('/activity-popup', (req, res, url) => send(res, 200, 'text/html; charset=utf-8', pages.activityPopup({ token: params(url).text('token', 'act') }), cacheable));
  r.set('/activity-ahead', (req, res, url) => send(res, 200, 'text/html; charset=utf-8', pages.activityAhead({ token: params(url).text('token', 'act') }), cacheable));
  r.set('/activity-leave', (req, res, url) => send(res, 200, 'text/html; charset=utf-8', pages.activityLeave({ token: params(url).text('token', 'act') }), cacheable));
  // The page agent's pages (see pages.agent).
  r.set('/agent', (req, res, url, { host }) => {
    const token = params(url).text('token', 'agent');
    sendHtml(
      res,
      pages.agent({
        token,
        payFrame: `${site.origin('pay')}/agent-frame?token=${token}`,
        // The site's own address: another site than example.test, so Chrome runs it in a process of its own.
        otherFrame: `http://127.0.0.1:${site.hosts[host].port}/agent-frame?token=${token}-other`,
        hiddenFrame: `${site.origin('app')}/agent-frame?token=${token}-cross`,
        excludedFrame: `${site.origin('cdn')}/agent-excluded?token=${token}`,
      }),
    );
  });
  r.set('/agent-frame', (req, res, url) => sendHtml(res, pages.agentFrame({ token: params(url).text('token', 'agent') })));
  r.set('/agent-excluded', (req, res, url) => sendHtml(res, pages.agentExcluded({ token: params(url).text('token', 'agent') })));
  r.set('/agent-base', (req, res, url) => sendHtml(res, pages.agentBase({ token: params(url).text('token', 'agent') })));
  // The page agent's inputs (see pages.inputs).
  r.set('/inputs', (req, res, url) => {
    const token = params(url).text('token', 'inputs');
    sendHtml(res, pages.inputs({ token, payFrame: `${site.origin('pay')}/inputs-pay?token=${token}` }));
  });
  r.set('/inputs-pay', (req, res, url) => sendHtml(res, pages.inputsPay({ token: params(url).text('token', 'inputs') })));
  r.set('/inputs-otp', (req, res, url) => sendHtml(res, pages.inputsOtp({ token: params(url).text('token', 'inputs') })));
  r.set('/otp-auto', (req, res, url) => sendHtml(res, pages.otpAuto({ token: params(url).text('token', 'inputs') })));
  // Value links (see pages.links).
  r.set('/links', (req, res, url) => sendHtml(res, pages.links({ token: params(url).text('token', 'links') })));
  // The walk netcapture timeline is tested on (see pages.timelineList).
  r.set('/timeline', (req, res, url) => sendHtml(res, pages.timelineList({ token: params(url).text('token', 'timeline') })));
  r.set('/timeline/edit', (req, res, url) => sendHtml(res, pages.timelineEdit({ token: params(url).text('token', 'timeline') })));
  r.set('/timeline/post', (req, res, url) => sendHtml(res, pages.timelinePost({ token: params(url).text('token', 'timeline') })));
  r.set('/timeline/other', (req, res, url) => sendHtml(res, pages.timelineOther({ token: params(url).text('token', 'timeline') })));
  // What a web UI must show as text (see pages.hostile).
  r.set('/hostile', (req, res, url) => sendHtml(res, pages.hostile({ token: params(url).text('token', 'hostile') })));
  r.set('/timeline/app.css', (req, res) => send(res, 200, 'text/css', 'main { font-family: sans-serif; }\n'));
  r.set('/timeline/app.js', (req, res) => send(res, 200, 'application/javascript', "document.body.dataset.app = 'loaded';\n"));
  /** The edit page's form: a POST answered with a redirect to the post, as a form that saves does. */
  r.set('/timeline/save', async (req, res, url, { row }) => {
    row.body = (await readBody(req)).toString('utf8');
    res.writeHead(302, { location: `/timeline/post?token=${encodeURIComponent(params(url).text('token', 'timeline'))}`, 'cache-control': 'no-store', 'content-length': '0' });
    res.end();
  });
  // --- the shop (netcapture endpoints) -------------------------------------------
  const shopToken = (url) => params(url).text('token', 'shop');
  const shopJson = (res, status, value) => send(res, status, 'application/json', JSON.stringify(value));
  /** A write the shop's API refuses without the page's CSRF token in X-CSRF-Token. Any token of the site's pages is taken. */
  const shopAllowed = (req) => /^csrf-[A-Za-z0-9._-]+-7f3a9c2e$/.test(String(req.headers['x-csrf-token'] ?? ''));
  /** The orders the shop's API has created, by id. */
  const created = new Map();
  r.set('/shop', (req, res, url) => sendHtml(res, pages.shop({ token: shopToken(url), cdn: site.origin('cdn') })));
  r.set('/shop/orders/:id', (req, res, url) => {
    const id = Number(url.pathname.split('/').pop());
    sendHtml(res, pages.shopOrder({ token: shopToken(url), id }));
  });
  r.set('/shop/sign-in', async (req, res, url, { row }) => {
    if (req.method !== 'POST') return sendHtml(res, pages.shopSignIn({ token: shopToken(url) }));
    row.body = (await readBody(req)).toString('utf8');
    res.writeHead(302, { location: `/shop?token=${encodeURIComponent(shopToken(url))}&signed=1`, 'cache-control': 'no-store', 'content-length': '0' });
    res.end();
  });
  r.set('/shop/shop.css', (req, res) => send(res, 200, 'text/css', 'main { font-family: sans-serif; }\n'));
  r.set('/shop/shop.js', (req, res) => send(res, 200, 'application/javascript', "document.body.dataset.shop = 'loaded';\n"));
  r.set('/shop/logo.png', (req, res) => send(res, 200, 'image/png', PNG));
  r.set('/shop/api/cart', (req, res) => shopJson(res, 200, { cart: { id: 5001, total: 12.5, lines: [{ sku: 'tea-01', qty: 2 }] } }));
  r.set('/shop/api/orders', async (req, res, url, { row }) => {
    if (req.method !== 'POST') return shopJson(res, 200, { items: SHOP_ORDERS });
    row.body = (await readBody(req)).toString('utf8');
    if (!shopAllowed(req)) return shopJson(res, 403, { error: 'no csrf token' });
    const id = 2001 + created.size;
    created.set(id, { id, status: 'new' });
    shopJson(res, 201, { order: { id, status: 'new' } });
  });
  r.set('/shop/api/orders/:id', (req, res, url) => {
    const id = Number(url.pathname.split('/').pop());
    const order = SHOP_ORDERS.find((o) => o.id === id) ?? created.get(id);
    if (!order) return shopJson(res, 404, { error: 'not found' });
    shopJson(res, 200, { order: { ...order, lines: [{ sku: 'tea-01', qty: 2 }], coupon: id === 1002 ? { code: 'SPRING' } : null } });
  });
  r.set('/shop/api/cart/customer', async (req, res, url, { row }) => {
    row.body = (await readBody(req)).toString('utf8');
    if (!shopAllowed(req)) return shopJson(res, 403, { error: 'no csrf token' });
    let email = '';
    try {
      email = String(JSON.parse(row.body).email ?? '');
    } catch {
      /* no email */
    }
    if (!email.includes('@')) return shopJson(res, 422, { error: 'email required' });
    shopJson(res, 200, { ok: true, customer: { email } });
  });
  r.set('/shop/api/customers/lookup', (req, res, url) => {
    const email = String(url.searchParams.get('email') ?? '');
    shopJson(res, 200, { customer: { id: 7001, email, name: 'Ada' } });
  });
  // --- the archive (netcapture export --format wacz; see pages.archive) -------------
  const archiveToken = (url) => params(url).text('token', 'archive');
  r.set('/archive', (req, res, url) => {
    const p = params(url);
    sendHtml(res, pages.archive({ token: archiveToken(url), visit: p.int('visit', 1, { min: 1, max: 9 }), app: site.origin('app') }));
  });
  /** Revalidated on each use (no-cache): a request with its ETag gets a 304. */
  r.set('/archive/style.css', (req, res, url) => {
    const etag = `"${archiveToken(url)}-style"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-cache' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/css', etag, 'cache-control': 'no-cache' });
    res.end(archiveStyle(archiveToken(url)));
  });
  r.set('/archive/app.js', (req, res, url) => {
    res.writeHead(200, { 'content-type': 'application/javascript', 'content-encoding': 'gzip', 'cache-control': 'no-store' });
    res.end(gzipSync(archiveScript(archiveToken(url))));
  });
  r.set('/archive/legacy.txt', (req, res) => send(res, 200, 'text/plain; charset=windows-1252', Buffer.from(ARCHIVE_LEGACY_TEXT, 'latin1')));
  r.set('/archive/logo.png', (req, res) => send(res, 200, 'image/png', PNG));
  r.set('/archive/cookie', (req, res, url) => sendJson(res, { ok: true }, { 'set-cookie': `archive_session=${archiveCookie(archiveToken(url))}; Path=/; HttpOnly` }));
  /** Any method, with the CORS a page of the blog host needs to POST JSON with an X-Archive header from another origin. */
  r.set('/archive/api', async (req, res, url, { row }) => {
    const cors = { 'access-control-allow-origin': site.origin('blog'), 'access-control-allow-headers': 'content-type, x-archive', 'access-control-allow-methods': 'POST, PUT' };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'cache-control': 'no-store' });
      return res.end();
    }
    row.body = (await readBody(req)).toString('utf8');
    sendJson(res, { ok: true, method: req.method }, cors);
  });
  r.set('/archive/beacon', async (req, res, url, { row }) => {
    row.body = (await readBody(req)).toString('utf8');
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
  });
  r.set('/archive/sign-in', async (req, res, url, { row }) => {
    row.body = (await readBody(req)).toString('utf8');
    sendHtml(res, pages.archiveSignedIn({ token: archiveToken(url) }));
  });
  r.set('/archive/done', (req, res) => sendJson(res, { ok: true }));
  /** A beacon's collector, on the cdn host, which serves no pages: 204, whatever it is sent. */
  r.set('/v2/collect', async (req, res, url, { row }) => {
    row.body = (await readBody(req)).toString('utf8');
    res.writeHead(204, { 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    res.end();
  });
  r.set('/admin/posts', (req, res, url) =>
    sendHtml(res, pages.adminPosts({ token: params(url).text('token', 'posts'), rows: params(url).int('rows', 500, { min: 1, max: 5000 }) })),
  );
  // The blog admin the screens and coverage reports read (see pages.adminDashboard and pages.adminEdit).
  const adminToken = (url) => params(url).text('token', 'admin');
  r.set('/admin', (req, res, url) => sendHtml(res, pages.adminDashboard({ token: adminToken(url), saved: url.searchParams.has('saved') })));
  r.set('/admin/api/stats', (req, res) => sendJson(res, { views: 1234 }));
  r.set('/admin/posts/:id/edit', (req, res, url) => sendHtml(res, pages.adminEdit({ token: adminToken(url), id: Number(url.pathname.split('/')[3]) })));
  /** A post saved: what it was sent is kept, and the dashboard is shown, as a server redirects after a POST. */
  r.set('/admin/posts/:id', async (req, res, url, { row }) => {
    if (req.method !== 'POST') return send(res, 405, 'text/plain', 'POST only');
    row.body = (await readBody(req)).toString('utf8');
    res.writeHead(303, { location: `/admin?token=${encodeURIComponent(adminToken(url))}&saved=${url.pathname.split('/')[3]}`, 'cache-control': 'no-store', 'content-length': '0' });
    res.end();
  });
  r.set('/app', (req, res, url) => sendHtml(res, pages.appView({ token: params(url).text('token', 'app'), rows: params(url).int('rows', 2000, { min: 1, max: 20000 }) })));
  r.set('/app/views', (req, res, url) => sendHtml(res, pages.appViews({ token: params(url).text('token', 'app') })));
  // Outlines (see pages.outlineCases, pages.outlineShop, pages.outlineEcho and pages.outlineStorm).
  r.set('/outline/cases', (req, res, url) => sendHtml(res, pages.outlineCases({ token: params(url).text('token', 'outline') })));
  const shop = (req, res, url) => {
    const token = params(url).text('token', 'outline');
    sendHtml(res, pages.outlineShop({ token, cardFrame: `${site.origin('pay')}/outline/card?token=${token}` }));
  };
  r.set('/outline/shop', shop);
  r.set('/outline/shop/checkout', shop);
  r.set('/outline/card', (req, res, url) => sendHtml(res, pages.outlineCard({ token: params(url).text('token', 'outline') })));
  const echo = (req, res, url) => sendHtml(res, pages.outlineEcho({ token: params(url).text('token', 'outline') }));
  r.set('/outline/echo', echo);
  r.set('/outline/echo/next', echo);
  r.set('/outline/storm', (req, res, url) => {
    const p = params(url);
    const layout = p.text('layout', 'table');
    if (!['table', 'divs', 'bare'].includes(layout)) throw new BadRequest('bad layout');
    sendHtml(res, pages.outlineStorm({ token: p.text('token', 'storm'), rows: p.int('rows', 3000, { min: 1, max: 30000 }), layout }));
  });
  // Snapshots (see pages.snapshotCases and the pages it frames). Its <base> is /snapshot/.
  const storageToken = (url) => params(url).text('token', 'storage');
  r.set('/storage', (req, res, url) => send(res, 200, 'text/html; charset=utf-8', pages.storagePage({ token: storageToken(url), cdn: site.origin('cdn') }), { 'content-security-policy': "img-src 'self'" }));
  r.set('/storage/frame', (req, res, url) => sendHtml(res, pages.storageFrame({ token: storageToken(url) })));
  r.set('/storage/heavy', (req, res, url) => {
    const p = params(url);
    sendHtml(
      res,
      pages.storageHeavy({
        token: p.text('token', 'heavy'),
        keys: p.int('keys', 1000, { min: 1, max: 5000 }),
        size: p.int('size', 1000, { min: 1, max: 100_000 }),
        records: p.int('records', 0, { min: 0, max: 2_000_000 }),
        escaped: p.int('escaped', 0, { min: 0, max: 1_000_000 }),
      }),
    );
  });
  // A session cookie, a cookie Chrome refuses (SameSite=None without Secure), and one for another path.
  r.set('/storage/cookie', (req, res, url) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'set-cookie': [`nc_store=${storageCookie(storageToken(url))}; Path=/; SameSite=Strict; HttpOnly`, 'nc_refused=1; Path=/; SameSite=None', 'nc_scoped=1; Path=/storage/scoped'],
    });
    res.end('{"ok":true}');
  });
  r.set('/storage/api', (req, res) => sendJson(res, { ok: true }));
  const snapToken = (url) => params(url).text('token', 'snapshot');
  r.set('/snapshot/cases', (req, res, url) => sendHtml(res, pages.snapshotCases({ token: snapToken(url), pay: site.origin('pay'), cdn: site.origin('cdn') })));
  r.set('/snapshot/more', (req, res, url) => sendHtml(res, pages.snapshotMore({ token: snapToken(url), cdn: site.origin('cdn') })));
  r.set('/snapshot/frame', (req, res, url) => sendHtml(res, pages.snapshotFrame({ token: snapToken(url), depth: params(url).int('depth', 1, { min: 1, max: 2 }) })));
  r.set('/snapshot/card', (req, res, url) => sendHtml(res, pages.snapshotCard({ token: snapToken(url) })));
  r.set('/snapshot/ad', (req, res, url) => sendHtml(res, pages.snapshotAd({ token: snapToken(url), n: params(url).int('n', 1, { max: 9 }) })));
  r.set('/snapshot/next', (req, res, url) => sendHtml(res, html(`Next ${snapToken(url)}`, '<p>next</p>')));
  /** A stylesheet with a background relative to it and an @import, which the cases' script adds a rule to. */
  r.set('/snapshot/site.css', (req, res) => send(res, 200, 'text/css', '@import url("imported.css");\n.bg-link { background: url("img/dot.png?v=7"); }\n'));
  r.set('/snapshot/imported.css', (req, res) => send(res, 200, 'text/css', '.imported { color: teal; }\n'));
  r.set('/snapshot/plain.css', (req, res) => send(res, 200, 'text/css', '.plain { color: gray; }\n'));
  /** A stylesheet whose URL has no extension. */
  r.set('/snapshot/style', (req, res) => send(res, 200, 'text/css', '.extensionless { color: black; }\n'));
  r.set('/snapshot/img/dot.png', (req, res) => send(res, 200, 'image/png', PNG));
  /** A stylesheet a redirect serves from another directory, whose image and @import are relative to where it is served from. */
  r.set('/snapshot/moved.css', (req, res, url) => {
    res.writeHead(302, { location: `/snapshot/moved/sheet.css${url.search}`, 'cache-control': 'no-store', 'content-length': '0' });
    res.end();
  });
  r.set('/snapshot/moved/sheet.css', (req, res) => send(res, 200, 'text/css', '@import "more.css";\n.moved { background: url("img/dot.png?v=10") no-repeat; }\n'));
  r.set('/snapshot/moved/more.css', (req, res) => send(res, 200, 'text/css', '.moved { color: maroon; }\n'));
  r.set('/snapshot/moved/img/dot.png', (req, res) => send(res, 200, 'image/png', PNG));
  /** A stylesheet that alone names an @import and a font, each behind a redirect, which the page's documents never name. */
  r.set('/snapshot/imports.css', (req, res) =>
    send(res, 200, 'text/css', '@import url("moved.css?from=import");\n@font-face { font-family: NcFonted; src: url("/redirect?to=/snapshot/font.woff2") format("woff2"); }\n.fonted { font-family: NcFonted, sans-serif; }\n'),
  );
  r.set('/snapshot/font.woff2', (req, res) => send(res, 200, 'font/woff2', FONT));
  /** The activity page's form: a POST answered with a redirect to the next page, as a form that saves does. */
  r.set('/activity-post', async (req, res, url) => {
    await readBody(req);
    res.writeHead(302, { location: `/activity-next?token=${encodeURIComponent(params(url).text('token', 'act'))}&posted=1`, 'cache-control': 'no-store', 'content-length': '0' });
    res.end();
  });
  r.set('/form-sink', async (req, res) => {
    const bytes = (await readBody(req)).length;
    sendHtml(res, pages.formSink({ method: req.method, bytes }));
  });

  // --- endpoints -----------------------------------------------------------
  r.set('/api/items.json', (req, res, url) => {
    const token = params(url).text('token', 'fixture-token');
    sendJson(res, {
      token,
      items: [
        { id: 1, name: 'alpha' },
        { id: 2, name: 'beta' },
        { id: 3, name: 'gamma' },
      ],
    });
  });
  /** What a page polls for: no notifications. */
  r.set('/api/notifications', (req, res) => sendJson(res, { items: [] }));
  /** A typeahead's answer: the names, of a fixed few, that begin with what q says, which is not echoed. */
  r.set('/api/lookup', (req, res, url) => {
    const q = String(url.searchParams.get('q') ?? '').toLowerCase();
    sendJson(res, { names: ['spring update', 'summer plans', 'winter notes'].filter((name) => q && name.startsWith(q)) });
  });
  /** Answers any method with the method and the request body (parsed when it is JSON). */
  r.set('/api/echo', async (req, res) => {
    const text = (await readBody(req)).toString('utf8');
    let received = text;
    try {
      received = JSON.parse(text);
    } catch {
      /* not JSON: echoed as text */
    }
    sendJson(res, { method: req.method, received });
  });
  /**
   * Answers any method with {"ok":true} and nothing of what it was sent, so
   * that a credential sent to it is found in a capture only where the
   * request carried it. The body it got is kept on the request log
   * (row.body), as received.
   */
  r.set('/api/sink', async (req, res, url, { row }) => {
    row.body = (await readBody(req)).toString('utf8');
    sendJson(res, { ok: true });
  });
  /**
   * An API of the site's own that a page sends the netcapture secret to, as
   * one that talks to a netcapture server through its own backend does. The
   * x-netcapture-secret header it got comes back under that name and as
   * x-netcapture-secret-echo, so the secret is in request and response
   * headers. The body names the headers it got, without their values.
   */
  r.set('/api/secret-echo', (req, res) => {
    const secret = req.headers['x-netcapture-secret'] ?? '';
    const received = Object.keys(req.headers)
      .filter((name) => name.includes('x-netcapture-secret'))
      .sort();
    sendJson(res, { received }, { 'x-netcapture-secret': secret, 'x-netcapture-secret-echo': secret });
  });
  /** JSON of about `bytes` bytes; compresses well. */
  r.set('/json', (req, res, url) => {
    const p = params(url);
    sendJson(res, bigJson(p.int('bytes', 1000), p.text('token', 'fixture-token')));
  });
  /** JSON of exactly `bytes` bytes that does not compress; the same for the same token. */
  r.set('/random', (req, res, url) => {
    const p = params(url);
    sendJson(res, randomJson(p.int('bytes', 1000), p.text('token', 'random')));
  });
  /** `bytes` bytes of application/octet-stream; the same for the same seed. */
  r.set('/binary', (req, res, url) => {
    const p = params(url);
    send(res, 200, 'application/octet-stream', noise(p.int('bytes', 1024), p.text('seed', 'binary')));
  });
  r.set('/image.png', (req, res) => send(res, 200, 'image/png', PNG));
  /**
   * JSON answered after `ms`. With split=1 the headers and the first byte go
   * out at once and the rest after `ms`, so the response is under way but
   * not finished.
   */
  r.set('/slow', async (req, res, url) => {
    const p = params(url);
    const ms = p.int('ms', 1000, { max: 600_000 });
    const body = bigJson(p.int('bytes', 200), p.text('token', 'slow-token'));
    if (p.int('split', 0, { max: 1 })) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.write(body.slice(0, 1));
      await sleep(ms);
      return res.end(body.slice(1));
    }
    await sleep(ms);
    sendJson(res, body);
  });
  /**
   * A chain of `hops` redirects (status 301, 302, 303, 307 or 308) ending at
   * `to`, a path on this host or, with `host`, on another host of the site.
   */
  r.set('/redirect', (req, res, url) => {
    const p = params(url);
    const hops = p.int('hops', 1, { max: 20 });
    const status = p.int('status', 302, { min: 301, max: 308 });
    if (![301, 302, 303, 307, 308].includes(status)) throw new BadRequest('bad status');
    const to = url.searchParams.get('to') || '/blank';
    if (!to.startsWith('/') || to.startsWith('//')) throw new BadRequest('to must be a path');
    const host = p.text('host', '');
    if (host && !HOSTS.includes(host)) throw new BadRequest('bad host');
    let location;
    if (hops > 1) {
      const next = new URLSearchParams(url.searchParams);
      next.set('hops', String(hops - 1));
      location = `/redirect?${next}`;
    } else {
      location = host ? `${site.origin(host)}${to}` : to;
    }
    res.writeHead(status, { location, 'cache-control': 'no-store', 'content-length': '0' });
    res.end();
  });
  /**
   * A GraphQL endpoint, enough for a client to get an answer: each request
   * (one, or an array for a batch, POSTed as JSON, or the query string of a
   * GET) is answered with the operation it names, or for a persisted query
   * without a name, the hash.
   */
  r.set('/graphql', async (req, res, url) => {
    let body;
    if (req.method === 'GET') {
      const extensions = url.searchParams.get('extensions');
      body = { operationName: url.searchParams.get('operationName'), query: url.searchParams.get('query') };
      try {
        body.extensions = extensions ? JSON.parse(extensions) : undefined;
      } catch {
        throw new BadRequest('bad extensions');
      }
    } else {
      try {
        body = JSON.parse((await readBody(req)).toString('utf8'));
      } catch {
        throw new BadRequest('bad JSON');
      }
    }
    const answer = (op) => {
      const name = op?.operationName || /\b(?:query|mutation|subscription)\s+([_A-Za-z]\w*)/.exec(op?.query ?? '')?.[1] || null;
      return name ? { data: { operation: name } } : { data: { persisted: op?.extensions?.persistedQuery?.sha256Hash ?? null } };
    };
    sendJson(res, Array.isArray(body) ? body.map(answer) : answer(body));
  });
  /**
   * A JSON-RPC 2.0 endpoint: each call (one, or an array for a batch) is
   * answered with its method; a notification (no id) gets no answer, and a
   * request of notifications only gets 204.
   */
  r.set('/rpc', async (req, res) => {
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8'));
    } catch {
      throw new BadRequest('bad JSON');
    }
    const calls = Array.isArray(body) ? body : [body];
    const answers = calls.filter((c) => c?.id != null).map((c) => ({ jsonrpc: '2.0', id: c.id, result: { method: c.method } }));
    if (!answers.length) {
      res.writeHead(204, { 'cache-control': 'no-store' });
      return res.end();
    }
    sendJson(res, Array.isArray(body) ? answers : answers[0]);
  });
  /** Server-sent events: `n` 'tick' events `interval` ms apart, then the stream ends. */
  r.set('/sse', async (req, res, url) => {
    const p = params(url);
    const n = p.int('n', 3, { max: 10_000 });
    const interval = p.int('interval', 100, { max: 60_000 });
    const token = p.text('token', 'sse');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    // A long retry, so a browser that sees the stream end does not come back at once.
    res.write('retry: 60000\n\n');
    let gone = false;
    res.on('close', () => (gone = true));
    for (let i = 0; i < n && !gone; i++) {
      if (i) await sleep(interval);
      res.write(`id: ${i}\nevent: tick\ndata: ${JSON.stringify({ i, token })}\n\n`);
    }
    res.end();
  });
  /**
   * A small JSON body served as the type `as` names (see TYPED), or with no
   * Content-Type at all for `none`.
   */
  r.set('/typed', (req, res, url) => {
    const p = params(url);
    const as = p.text('as', 'none');
    if (!Object.hasOwn(TYPED, as)) throw new BadRequest('bad as');
    res.writeHead(200, { ...(TYPED[as] ? { 'content-type': TYPED[as] } : {}), 'cache-control': 'no-store' });
    res.end(JSON.stringify({ as, token: p.text('token', 'typed') }));
  });
  /**
   * A stylesheet with an ETag, which a browser revalidates each time it is
   * asked for (no-cache): a request with its ETag in If-None-Match gets a 304,
   * without a body or a Content-Type.
   */
  r.set('/etag-asset', (req, res, url) => {
    const token = params(url).text('token', 'etag');
    const etag = `"${token}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-cache' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/css', etag, 'cache-control': 'no-cache' });
    res.end(`/* ${token} */ body { color: teal; }`);
  });
  /** Sets a session cookie for the /headers-page in question. split with late=1. */
  r.set('/set-cookie', async (req, res, url) => {
    const p = params(url);
    const { cookie } = headerSecrets({ tab: p.text('tab'), phase: p.text('phase'), run: p.text('run') });
    await sendLate(res, p.has('late'), { 'set-cookie': `nc_session_${p.text('tab')}=${cookie}; Path=/; HttpOnly` }, { ok: true });
  });
  r.set('/api/private', async (req, res, url) => {
    const p = params(url);
    const i = p.text('i');
    await sendLate(res, i === 'late', {}, { ok: true, tab: p.text('tab'), phase: p.text('phase'), i });
  });

  return r;
}

/** JSON whose body, when `late`, follows the headers 300 ms later. */
async function sendLate(res, late, headers, body) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  const text = JSON.stringify(body);
  if (!late) return res.end(text);
  res.write(text.slice(0, 1));
  await sleep(300);
  res.end(text.slice(1));
}

// ---------------------------------------------------------------------------
// WebSocket endpoint
// ---------------------------------------------------------------------------

/**
 * /ws: every text message comes back as "echo:<message>" and every binary
 * one unchanged, or with quiet=1 nothing comes back. push=N sends N JSON
 * messages ({ seq, token }) `interval` ms apart from the open; close=<code>
 * then closes the socket with that code.
 */
function handleSocket(site, ws, { host, url, log }) {
  const p = params(url);
  const token = p.text('token', 'ws');
  const quiet = p.int('quiet', 0, { max: 1 }) === 1;
  // feed=shop: the shop's events, two of them, pushed once a client subscribes.
  const feed = p.text('feed', '');
  const pushFeed = () => {
    for (const message of [
      { event: 'cart.updated', cart: { id: 5001, total: 12.5 } },
      { event: 'order.status', order: { id: 1001 }, status: 'shipped' },
    ]) {
      const text = JSON.stringify(message);
      if (ws.send(text)) log.frames.push({ dir: 'out', at: Date.now(), binary: false, data: text });
    }
  };
  ws.on('message', (data, binary) => {
    log.frames.push({ dir: 'in', at: Date.now(), binary, data: binary ? data.toString('base64') : data });
    site.emit('ws-message', log, log.frames.at(-1));
    if (feed === 'shop' && !binary && /"subscribe"/.test(data)) pushFeed();
    if (quiet) return;
    const reply = binary ? data : `echo:${data}`;
    if (ws.send(reply)) log.frames.push({ dir: 'out', at: Date.now(), binary, data: binary ? data.toString('base64') : reply });
  });
  ws.on('close', (code, reason) => {
    log.closedAt = Date.now();
    log.closeCode = code;
    log.closeReason = reason;
    site.emit('ws-close', log);
  });
  const push = p.int('push', 0, { max: 100_000 });
  const interval = p.int('interval', 100, { max: 60_000 });
  const closeWith = p.int('close', 0, { max: 4999 });
  if (!push && !closeWith) return;
  (async () => {
    for (let seq = 0; seq < push && ws.open; seq++) {
      if (seq) await sleep(interval);
      const message = JSON.stringify({ seq, token, host });
      if (ws.send(message)) log.frames.push({ dir: 'out', at: Date.now(), binary: false, data: message });
    }
    if (closeWith) ws.close(closeWith, 'server closed');
  })();
}

// ---------------------------------------------------------------------------
// The site
// ---------------------------------------------------------------------------

/**
 * Start the site: one listener per host on 127.0.0.1.
 *
 * basePort: with a number, the hosts take that port and the next three, in
 * HOSTS order (8790 when run from the command line). Without, each host
 * takes a free port.
 *
 * Resolves to an EventEmitter with:
 *   hosts         { blog: { name, port, origin }, ... }
 *   origin(host)  'http://blog.example.test:8790'
 *   url(path, host = 'blog')
 *   requests      one row per HTTP request: { seq, at, finishedAt, host,
 *                 method, path, headers, status, upgrade }; finishedAt is set
 *                 when the last byte of the response has been handed to the
 *                 network ('finish'), or stays null if the client went away
 *   sockets       one row per WebSocket: { id, host, path, openedAt, frames:
 *                 [{ dir: 'in'|'out', at, binary, data }], closedAt,
 *                 closeCode, closeReason }
 *   waitFor(predicate, { timeout, what })  resolves to the first request
 *                 row (past or future) the predicate accepts once finished
 *   route(path, handler)  adds or replaces a route on every host
 *   stop()
 * Events: 'request' (row) when one arrives, 'response' (row) when it is
 * finished, 'ws-open' (socket), 'ws-message' (socket, frame), 'ws-close' (socket).
 */
export async function startSite({ basePort } = {}) {
  if (basePort != null && !(Number.isInteger(basePort) && basePort >= 1 && basePort + HOSTS.length - 1 <= 65535)) {
    throw new RangeError(`basePort ${basePort} leaves no room for ${HOSTS.length} consecutive ports below 65536`);
  }
  const site = new EventEmitter();
  site.setMaxListeners(100);
  site.hosts = {};
  site.requests = [];
  site.sockets = [];
  site.origin = (host = 'blog') => {
    const h = site.hosts[host];
    if (!h) throw new Error(`no host ${host}; the site has ${HOSTS.join(', ')}`);
    return h.origin;
  };
  site.url = (path = '/', host = 'blog') => `${site.origin(host)}${path.startsWith('/') ? path : `/${path}`}`;
  const table = routes(site);
  site.route = (path, handler) => table.set(path, handler);

  const servers = [];
  const close = (server) =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  let seq = 0;
  let socketSeq = 0;
  const live = new Set();

  for (const [i, host] of HOSTS.entries()) {
    const server = createServer((req, res) => {
      const url = new URL(req.url, `http://${host}.${DOMAIN}`);
      const row = {
        seq: ++seq,
        at: Date.now(),
        finishedAt: null,
        host,
        method: req.method,
        path: url.pathname + url.search,
        headers: req.headers,
        status: null,
        upgrade: false,
      };
      site.requests.push(row);
      site.emit('request', row);
      res.on('finish', () => {
        row.finishedAt = Date.now();
        row.status = res.statusCode;
        site.emit('response', row);
      });
      const status = url.pathname.match(/^\/status\/([2-5]\d\d)$/);
      if (status) return send(res, Number(status[1]), 'text/plain', `status ${status[1]}`);
      // A route with a segment that is a number is set with `:id` in its place (see the shop's and the blog admin's).
      const handler = table.get(url.pathname) ?? table.get(url.pathname.replace(/\/\d{1,9}(?=\/|$)/g, '/:id'));
      if (!handler) return send(res, 404, 'text/plain', 'not found');
      Promise.resolve()
        .then(() => handler(req, res, url, { host, site, row }))
        .catch((err) => {
          if (res.headersSent) return res.destroy();
          send(res, err instanceof BadRequest ? 400 : 500, 'text/plain', String(err.message || err));
        });
    });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, `http://${host}.${DOMAIN}`);
      const row = {
        seq: ++seq,
        at: Date.now(),
        finishedAt: Date.now(),
        host,
        method: req.method,
        path: url.pathname + url.search,
        headers: req.headers,
        status: null,
        upgrade: true,
      };
      site.requests.push(row);
      site.emit('request', row);
      if (url.pathname !== '/ws') {
        row.status = 404;
        socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        return site.emit('response', row);
      }
      let ws;
      try {
        params(url);
        ws = acceptWebSocket(req, socket, head);
      } catch {
        ws = null;
        socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      }
      row.status = ws ? 101 : 400;
      site.emit('response', row);
      if (!ws) return;
      const log = { id: ++socketSeq, host, path: row.path, openedAt: Date.now(), frames: [], closedAt: null, closeCode: null, closeReason: null };
      site.sockets.push(log);
      live.add(ws);
      ws.on('close', () => live.delete(ws));
      site.emit('ws-open', log);
      handleSocket(site, ws, { host, url, log });
    });
    const port = basePort == null ? 0 : basePort + i;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ port, host: BIND }, resolve);
      });
    } catch (err) {
      // The hosts before this one are listening: close them, so that a site
      // that failed to start leaves nothing open to keep the process alive.
      await Promise.all(servers.map(close));
      throw err;
    }
    const actual = server.address().port;
    site.hosts[host] = { name: `${host}.${DOMAIN}`, port: actual, origin: `http://${host}.${DOMAIN}:${actual}` };
    servers.push(server);
  }

  site.waitFor = (predicate, { timeout = 15_000, what = 'a request' } = {}) =>
    new Promise((resolve, reject) => {
      const done = site.requests.find((row) => row.finishedAt && predicate(row));
      if (done) return resolve(done);
      const onResponse = (row) => {
        if (!predicate(row)) return;
        clearTimeout(timer);
        site.off('response', onResponse);
        resolve(row);
      };
      const timer = setTimeout(() => {
        site.off('response', onResponse);
        reject(new Error(`the site served no ${what} within ${timeout} ms`));
      }, timeout);
      site.on('response', onResponse);
    });

  site.stop = async () => {
    for (const ws of live) ws.terminate();
    await Promise.all(servers.map(close));
  };
  return site;
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--base-port');
  const basePort = Number(i === -1 ? process.env.NETCAPTURE_SITE_BASE_PORT || DEFAULT_BASE_PORT : args[i + 1]);
  if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65532) {
    console.error('usage: node test/site/server.mjs [--base-port <port>]');
    process.exit(2);
  }
  const site = await startSite({ basePort });
  for (const host of HOSTS) console.log(`${site.origin(host)}/`);
  console.log(`\nStart Chrome with --host-resolver-rules="${HOST_RESOLVER_RULES}" to reach these names.`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => site.stop().then(() => process.exit(0)));
}
