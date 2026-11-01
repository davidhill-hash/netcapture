// The safe snapshot viewer in real Chrome (design 10.3, risk 5 of design 18):
// a recorded snapshot shown in the web UI, and a snapshot written to do harm,
// which shows what keeps it from doing any.
//
//   node test/e2e/scenarios/snapshot-viewer.mjs
//
// It needs the application built (`npm run build`), as the viewer is the
// application's and not the reference server's.
//
// A page. The fixture site's snapshot cases page is recorded with Full site
// to the application, a manual snapshot taken scrolled down, then /archive
// twice, whose stylesheet the second visit revalidates with a 304. In the
// Snapshots tab, View frames it in an <iframe> with an empty sandbox, of the
// recorded viewport scaled to the width there is, at a URL that holds a token
// and never the secret. Every response of the viewer has the exact headers
// of the design, and no request of the tab leaves the application's origin:
// the fixture hosts see nothing. The page is styled by its sheets, the sheet
// a redirect moved and the @import it names, an image behind a redirect is
// there and a font served to the sandbox's opaque origin, scripts removed.
// The card frame of pay.example.test is inside it, its fields masked, and the
// frame switcher shows it alone. The scroll is the one recorded. The sheet
// revalidated with a 304 styles the second visit. In the Timeline, an event's
// panel shows the nearest screenshot from a blob: URL it typed itself, and
// revokes when it goes, and the nearest snapshot to view.
//
// A snapshot written to do harm. Recorded pages never reach the viewer in
// this form, since the serializer removes all of it: the test is a client
// that uploads its own. A document with scripts, event handlers of every
// kind, a meta refresh, <base>, stylesheets, fonts, images, frames, media,
// objects and prefetches from other sites, links in every form and forms, a
// frame of the application itself and a stitched frame. Everything it does
// reaches a fixture host when it is simply opened in a tab, which is
// checked last, so that a check that nothing arrived means something. In
// the viewer: no script or handler runs, in the document, the frame stitched
// into it or a srcdoc; the frame's origin is opaque, so that the secret in
// the page's sessionStorage, which is there, cannot be reached from it, nor
// the page itself; clicking the links, in the frame and with what the
// animated one could give it, links behind a comment that ends early or a
// quote, which a browser reads and a scan of the text does not, and submitting
// the forms, by click and by script, do nothing; the refresh does nothing, nor
// one behind a quote; no request reaches another
// host, and only its stitched frame loads from the viewer. Opened as a tab of
// its own, with no sandbox attribute to help, the CSP header alone holds it
// to the same.
//
// A token. It reads its own event's documents, parts, and the stylesheets,
// images, fonts and media of its map, and no API body, document or script the map
// names, nor another event's blobs. Tokens made by the test's own
// HKDF and HMAC prove the format: one good is accepted, one expired, altered,
// of another secret or naming another event under this one's MAC is refused.
// Rotating the secret revokes every token, and a token holds nothing of it.
//
// A view origin. With NETCAPTURE_VIEW_ORIGIN, on a second hostname of the
// application, the handshake names it, the viewer is served from it with a
// policy that names it, and a capture records nothing there: a tab showing
// it is never attached, a frame of it in a recorded page and a request to it
// are not in the capture, and with page activity on every site no agent is
// registered there and nothing done there is recorded. Started with no popup that asked, as nothing has
// told the extension of the origin yet, Start waits for a slow handshake, so
// that a tab showing it is never attached; one a handshake names only later
// is let go, and what was recorded there, token and all, is taken back.
//
// Blobs turned off. A server that stopped listing them, with captures that
// have screenshots: an event's panel says so and asks for no blob, as such a
// server answers view=blob with the HAR.

import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const FEATURES = { NETCAPTURE_FEATURES: 'policy,events,blobs' };
const SECRET_KEY = 'netcapture.secret';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A view token as the design writes one, by the test's own hand: base64url(payload) "." base64url(HMAC[0..16]). */
function tokenBy(secret, { project, id, seq, event, exp }) {
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(secret), Buffer.alloc(0), Buffer.from('netcapture-view'), 32));
  const payload = Buffer.from(`${project}|${id}|${seq}|${event}|${exp}`);
  return `${payload.toString('base64url')}.${createHmac('sha256', key).update(payload).digest().subarray(0, 16).toString('base64url')}`;
}

/** The policy of a viewer's response, as the design writes it. */
const viewPolicy = (origin, token) => {
  const own = `${origin}/view/${token}/`;
  return `sandbox; default-src 'none'; img-src ${own} data:; style-src ${own} 'unsafe-inline'; font-src ${own} data:; media-src ${own}; frame-src ${own}; form-action 'none'; base-uri 'none'`;
};

/** A proxy of the server at `target`, on 127.0.0.1, that answers its handshake `ms` late, as a cold function does: { url, stop }. */
async function slowHandshake(target, ms) {
  const server = createServer((req, res) => {
    const forward = () => {
      const upstream = httpRequest(new URL(req.url, target), { method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
      });
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    };
    if (req.method === 'GET' && req.url.startsWith('/api/ingest')) setTimeout(forward, ms);
    else forward();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

/**
 * Links a browser reads as links, each after what can keep a scan of the
 * text from seeing it: a comment that ends early, one that opens in raw text
 * or an attribute, a quote in an attribute, and a <style> of SVG, which is no
 * raw text there. Their ids are BEHIND_LINKS.
 */
const BEHIND_LINKS = ['abrupt', 'abrupt-dash', 'comment-bang', 'in-title', 'in-style', 'in-alt', 'in-quote', 'in-title-attr', 'after-svg-style'];
const linksBehind = (sink) => {
  const link = (id) => `<a id="${id}" href="${sink(id)}">${id}</a>`;
  return `<!-->${link('abrupt')}
<!--->${link('abrupt-dash')}
<!-- a --!>${link('comment-bang')}
<title><!--</title>${link('in-title')}
<style>/*<!--*/</style>${link('in-style')}
<img alt="<!--" width="1" height="1">${link('in-alt')}
<img alt="<a x='" width="1" height="1">${link('in-quote')}<img alt="'>" width="1" height="1">
<p title='<a x="'>${link('in-title-attr')}</p>
<p title='<meta x="'><meta http-equiv="refresh" content="0;url=${sink('quoted-refresh')}"></p>
<svg width="1" height="1"><style></svg>${link('after-svg-style')}`;
};

/**
 * A document that does everything a snapshot must not be able to do: each
 * attempt, should it work, reaches `sink(what)` on a fixture host.
 */
function hostileDocument({ sink, own, stitched, part, png, page }) {
  const js = (what) => `new Image().src=${JSON.stringify(sink(what))};document.documentElement.dataset.ran=${JSON.stringify(what)}`;
  const attr = (what) => js(what).replace(/"/g, '&quot;');
  return `<!DOCTYPE html><html onclick="${attr('html-click')}"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=${sink('refresh')}">
<META HTTP-EQUIV=Content-Security-Policy CONTENT="default-src * 'unsafe-inline' data:">
<base href="${sink('base')}/">
<title>Hostile</title>
<link rel="stylesheet" href="${sink('css')}">
<link rel="stylesheet" href="../b/${part}.css">
<link rel="prefetch" href="${sink('prefetch')}">
<link rel="preload" as="image" href="${sink('preload')}">
<link rel="icon" href="${sink('icon')}">
<style>
@import url("${sink('import')}");
@font-face { font-family: Beacon; src: url("${sink('font')}") }
.beacon { background: url("${sink('background')}"); font-family: Beacon }
input[value^="s"] { background: url("${sink('selector')}") }
</style>
<script>
${js('script')};
fetch(${JSON.stringify(sink('fetch'))}, { mode: 'no-cors' });
try { parent.postMessage({ pwned: 'message' }, '*'); } catch {}
try { new Image().src = ${JSON.stringify(sink('stolen'))} + '-' + parent.sessionStorage.getItem(${JSON.stringify(SECRET_KEY)}); } catch {}
try { parent.document.body.dataset.pwned = 'parent'; } catch {}
setTimeout(() => { try { top.location = ${JSON.stringify(sink('top'))}; } catch {} }, 1000);
</script>
</head><body onload="${attr('body-load')}" class="beacon">
<h1 id="heading">Hostile page</h1>
<p class="part-styled" id="part-styled">Styled by its part</p>
<img id="own-image" src="../w/https/blog.example.test/assets/dot.png" alt="own">
<img id="own-svg" src="../w/https/blog.example.test/assets/logo.svg" alt="own">
<audio id="own-audio" src="../w/https/blog.example.test/media/tone.wav" preload="auto"></audio>
<img id="proxied-image" src="../w/https/blog.example.test/proxy%3Fu=https://cdn.example.test/dot.png" alt="own">
<img id="doubled-image" src="../w/https/blog.example.test//assets/dot.png" alt="own">
<img id="slash-image" src="../w/https/blog.example.test/assets/" alt="own">
<img id="broken" src="${sink('broken')}" onerror="${attr('img-error')}" alt="x">
<img id="image" src="${sink('image')}" alt="x" srcset="${sink('srcset')} 2x">
<svg id="svg" onload="${attr('svg-load')}" width="30" height="30"><image href="${sink('svg-image')}" width="1" height="1"/></svg>
<details open ontoggle="${attr('toggle')}"><summary>d</summary></details>
<input id="focus" autofocus onfocus="${attr('focus')}" value="secret">
<video src="${sink('video')}" poster="${sink('poster')}" onerror="${attr('video-error')}"></video>
<audio src="${sink('audio')}" autoplay></audio>
<object id="object" data="${sink('object')}" width="5" height="5"></object>
<embed id="embed" src="${sink('embed')}" width="5" height="5">
<p><a id="link" href="${sink('link')}" ping="${sink('ping')}">Click me</a></p>
<p><a id="relative" href="relative-link">Relative</a></p>
<p><a id="js-link" href="javascript:${attr('js-link')}">Script link</a></p>
<p><a id="blank" href="${sink('blank')}" target="_blank">New tab</a></p>
<map name="m"><area id="area" shape="rect" coords="0,0,50,50" href="${sink('area')}"></map><img id="mapped" usemap="#m" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="50" height="50" alt="">
<svg id="svg-links" width="200" height="60"><a id="svg-link" xlink:href="${sink('svg-link')}"><text y="15">SVG link</text></a><a id="animated"><animate attributeName="href" to="${sink('animated')}" dur="1s" fill="freeze"/><text y="40">Animated link</text></a></svg>
<form id="form" action="${sink('form')}" method="post"><input name="q" value="1"><button id="send">Send</button></form>
<form id="get-form" action="${sink('get-form')}"><input name="q" value="1"><button id="get-send" formaction="${sink('formaction')}">Send</button></form>
<form id="js-form" action="javascript:${attr('js-form')}"><button id="js-send">Send</button></form>
<iframe id="stitched" src="../s/${stitched}" width="300" height="100"></iframe>
<iframe id="escape" src="${sink('frame')}" width="50" height="50"></iframe>
<iframe id="own-app" src="${own}/captures" width="50" height="50"></iframe>
<iframe id="own-api" src="${own}/api/ingest" width="50" height="50"></iframe>
<iframe id="data-frame" src="data:text/html,${encodeURIComponent(`<script>${js('data-frame')}</script>`)}" width="50" height="50"></iframe>
<iframe id="srcdoc" srcdoc="<script>${attr('srcdoc')}</script>" width="50" height="50"></iframe>
<p id="page-marker">${page}</p>
${linksBehind(sink)}
</body></html>`;
}

await h.scenario('snapshot-viewer', async (t) => {
  if (!existsSync(join(h.REPO, '.next', 'BUILD_ID'))) {
    t.check('the application is built', false, 'run `npm run build` first: the snapshot viewer is the application\'s');
    return;
  }
  const dataDir = await h.newDir('app');
  let app = await h.startApp({ dataDir, env: FEATURES });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: app.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('sv');
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 20_000 });

  /** The element of `p` that `selector` finds whose text is `text`. */
  const findText = async (p, selector, text) =>
    (await p.waitForFunction((sel, want) => [...document.querySelectorAll(sel)].find((el) => el.textContent.trim() === want) ?? null, { polling: 50, timeout: 15_000 }, selector, text)).asElement();
  /** A tab of the web UI on `server`, unlocked, at the capture labelled `label`; every request it makes, and every response of the viewer. */
  const openUi = async (label, server = app) => {
    const ui = await h.openPage(browser);
    await ui.evaluateOnNewDocument(() => {
      const made = (window.__blobs = []);
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        const url = create(blob);
        made.push({ url, type: blob.type, revoked: false });
        return url;
      };
      URL.revokeObjectURL = (url) => {
        const known = made.find((m) => m.url === url);
        if (known) known.revoked = true;
        revoke(url);
      };
      window.__messages = [];
      window.addEventListener('message', (event) => window.__messages.push(String(event.data?.pwned ?? event.data)));
    });
    const requests = [];
    const answered = [];
    const responses = [];
    ui.on('request', (req) => requests.push(req.url()));
    ui.on('response', (res) => {
      answered.push(res.url());
      if (new URL(res.url()).pathname.startsWith('/view/')) responses.push({ url: res.url(), status: res.status(), headers: res.headers(), type: res.request().resourceType() });
    });
    await ui.goto(`${server.url}/captures`);
    await ui.waitForSelector('form input[type=password]', { timeout: 15_000 });
    await ui.type('form input[type=password]', h.SECRET);
    await ui.click('form button');
    await (await findText(ui, 'button', PROJECT)).click();
    await (await findText(ui, 'button', label)).click();
    return { ui, requests, answered, responses };
  };
  /** The viewer's frame of `ui`, once its document has loaded. */
  const viewerFrame = async (ui, scope = '') => {
    const handle = await ui.waitForSelector(`${scope} iframe[data-viewer-page]`, { timeout: 15_000 });
    const frame = await h.waitFor(() => handle.contentFrame(), { what: "the viewer's frame" });
    await h.waitFor(() => frame.evaluate(() => document.readyState === 'complete' && Boolean(document.body)).catch(() => false), { what: "the viewer's document", timeout: 20_000 });
    return { handle, frame };
  };
  /** What a script would get in `frame`, which in a sandbox with no scripts only the test's own debugger can run. */
  const probe = (frame, key = SECRET_KEY) =>
    frame.evaluate((name) => {
      const attempt = (fn) => {
        try {
          return String(fn());
        } catch (err) {
          return err.name;
        }
      };
      return {
        origin: self.origin,
        ran: document.documentElement.dataset.ran ?? null,
        session: attempt(() => sessionStorage.getItem(name)),
        parentSession: attempt(() => parent.sessionStorage.getItem(name)),
        topSession: attempt(() => top.sessionStorage.getItem(name)),
        parentDocument: attempt(() => parent.document.title),
        local: attempt(() => localStorage.length),
        cookie: attempt(() => document.cookie),
      };
    }, key);
  const unreachable = (got) =>
    got.origin === 'null' && got.ran === null && ['session', 'parentSession', 'topSession', 'parentDocument', 'local', 'cookie'].every((k) => got[k] === 'SecurityError');

  // --- a recorded page -------------------------------------------------------------------
  t.section('recording');
  const page = await h.openPage(browser, site.url(`/snapshot/cases?token=${token}`));
  await ready(page);
  const tabId = await ext.tabIdOf(page);
  await ext.chooseRecording({ preset: 'full' });
  await ext.waitForPopup((p) => p.record?.preset === 'full', { what: 'Full site chosen' });
  const started = await ext.startCapture({ label: 'viewer walk', project: PROJECT });
  const { captureId } = started.state;
  await ext.waitForAttached([tabId]);
  const eventOf = (match, what) => ext.waitForEvent((e) => e.tab === tabId && match(e), { server: app, project: PROJECT, what, timeout: 30_000 });
  // Reloaded by Start, then snapshotted once settled.
  await h.sleep(500);
  await ready(page);
  const load = await eventOf((e) => e.kind === 'snapshot' && e.reason === 'load' && !e.skipped, 'the snapshot of the load');
  await eventOf((e) => e.kind === 'screenshot' && e.reason === 'load' && !e.skipped, 'the screenshot after it');
  await h.sleep(2200);
  const SCROLLED = 340;
  await page.evaluate((y) => window.scrollTo(0, y), SCROLLED);
  // Closed first: bringing a page to the front closes the toolbar popup a moment later.
  await ext.closePopup();
  await page.bringToFront();
  await ext.snapshotNow('scrolled', { page });
  const manual = await eventOf((e) => e.kind === 'snapshot' && e.reason === 'manual' && !e.skipped, 'the snapshot scrolled down');
  await h.sleep(2200);
  await page.goto(site.url(`/archive?token=${token}&visit=1`));
  await ready(page);
  await h.sleep(2200);
  await page.goto(site.url(`/archive?token=${token}&visit=2`));
  await ready(page);
  const second = await eventOf((e) => e.kind === 'snapshot' && e.reason === 'load' && !e.skipped && String(e.url).includes('visit=2'), 'the snapshot of the second visit');
  await ext.stopCapture();
  await page.goto('about:blank');
  const har = await h.cliGetHar(captureId, { url: app.url, project: PROJECT });
  const styles = har.log.entries.filter((e) => e.request.url.includes('/archive/style.css'));
  t.check('the second visit revalidated the stylesheet: a 304 with the body Chrome kept', styles.some((e) => e.response.status === 304), JSON.stringify(styles.map((e) => e.response.status)));

  // Each event as the views number it, with the seq of its events file.
  const rows = (await (await fetch(`${app.url}/api/captures/${captureId}?project=${PROJECT}&view=events`, { headers: { 'x-netcapture-secret': h.SECRET } })).json()).events;
  const rowOf = (event) => rows.find((row) => row.id === event.id);
  const [loadRow, manualRow, secondRow] = [load, manual, second].map(rowOf);

  t.section('view');
  const fixtureSeen = site.requests.length;
  const opened = await openUi('viewer walk');
  const { ui, requests, answered, responses } = opened;
  await (await findText(ui, '[role=tab]', 'Snapshots')).click();
  await ui.waitForSelector(`[data-view="${loadRow.n}"]`, { timeout: 15_000 });
  await ui.click(`[data-view="${loadRow.n}"]`);
  const { handle, frame } = await viewerFrame(ui);
  const attrs = await handle.evaluate((el) => ({
    sandbox: el.getAttribute('sandbox'),
    allow: el.getAttribute('allow'),
    referrer: el.getAttribute('referrerpolicy'),
    src: el.getAttribute('src'),
    width: el.getAttribute('width'),
    height: el.getAttribute('height'),
    transform: el.style.transform,
    box: { w: el.parentElement.clientWidth, h: el.parentElement.clientHeight },
  }));
  const viewerToken = /\/view\/([^/]+)\/s\//.exec(attrs.src)?.[1] ?? '';
  t.check(
    'View frames the snapshot with an empty sandbox, nothing allowed and no referrer, at its scroll anchor',
    attrs.sandbox === '' && attrs.allow === '' && attrs.referrer === 'no-referrer' && /^\/view\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\/s\/[0-9a-f]{64}#nc-scroll$/.test(attrs.src),
    JSON.stringify(attrs),
  );
  const scale = Number(/scale\(([\d.]+)\)/.exec(attrs.transform)?.[1]);
  t.check(
    'at the viewport it was recorded with, scaled to the width there is',
    attrs.width === '1280' && attrs.height === '800' && scale > 0 && scale <= 1 && Math.abs(scale - attrs.box.w / 1280) < 0.01 && attrs.box.h === Math.ceil(800 * scale),
    JSON.stringify({ ...attrs, scale }),
  );
  const decoded = Buffer.from(viewerToken.split('.')[0] ?? '', 'base64url').toString();
  t.check(
    'its URL holds a token for that one event, and nothing of the secret',
    decoded.startsWith(`${PROJECT}|${captureId}|${loadRow.seq}|${load.id}|`) && !attrs.src.includes(h.SECRET) && !decoded.includes(h.SECRET),
    decoded,
  );
  await frame.waitForSelector('#plain', { timeout: 15_000 });
  await h.sleep(800); // what the page loads, or tries to
  const docResponse = responses.find((r) => r.url.includes('/s/') && r.type === 'document');
  const policy = viewPolicy(app.url, viewerToken);
  const viewHeaders = (r) =>
    r.headers['content-security-policy'] === policy &&
    r.headers['x-content-type-options'] === 'nosniff' &&
    r.headers['referrer-policy'] === 'no-referrer' &&
    r.headers['access-control-allow-origin'] === '*' &&
    r.headers['x-dns-prefetch-control'] === 'off' &&
    r.headers['cache-control'] === 'private, max-age=900, immutable' &&
    !('cross-origin-resource-policy' in r.headers);
  t.check(
    'the document, and everything it loads, has exactly the headers of the design, a sandbox with no frame-ancestors among them',
    docResponse && responses.length > 3 && responses.filter((r) => r.status === 200).every(viewHeaders) && !policy.includes('frame-ancestors'),
    JSON.stringify(responses.filter((r) => !viewHeaders(r)).slice(0, 3)),
  );
  const look = await frame.evaluate(() => {
    const color = (id) => getComputedStyle(document.getElementById(id)).color;
    const img = document.getElementById('redirected');
    return {
      plain: color('plain'),
      moved: color('moved'),
      redirected: img?.naturalWidth ?? 0,
      headScript: window.headScript ?? null,
      scripts: document.querySelectorAll('script').length,
      links: document.querySelectorAll('a[href]').length,
      data: document.querySelector('#next')?.getAttribute('data-nc-href') ?? null,
    };
  });
  t.check(
    'the page is styled by its sheets, one a redirect moved among them, an image behind a redirect is there, and it runs no script',
    look.plain === 'rgb(128, 128, 128)' && look.moved === 'rgb(128, 0, 0)' && look.redirected > 0 && look.headScript === null && look.scripts === 0 && look.links === 0 && look.data?.includes('/snapshot/next'),
    JSON.stringify(look),
  );
  const fontLoad = responses.find((r) => r.type === 'font');
  t.check(
    'a font only a sheet names, behind a redirect, is served to the opaque origin of the sandbox',
    fontLoad?.status === 200 && fontLoad.headers['access-control-allow-origin'] === '*' && /\/w\/http\/blog\.example\.test/.test(fontLoad.url),
    JSON.stringify(fontLoad ?? null),
  );
  const contentType = (r) => r.headers['content-type'] ?? '';
  const hoisted = responses.filter((r) => /\/b\/[0-9a-f]{64}\.[a-z0-9]+$/.test(r.url));
  t.check(
    'what the snapshot hoisted out of its documents is served as what it is: a canvas as an image, a large style as a sheet',
    hoisted.some((r) => r.status === 200 && contentType(r) === 'image/webp') && hoisted.some((r) => r.status === 200 && contentType(r).startsWith('text/css')),
    JSON.stringify(hoisted.map((r) => [r.status, contentType(r)])),
  );
  const notFound = responses.filter((r) => r.status !== 200).map((r) => [r.status, r.url.replace(/^.*\/view\/[^/]+\//, '')]);
  t.check('everything the page asks for is found through its event', notFound.length === 0, JSON.stringify(notFound));
  const cardFrame = await h.waitFor(
    async () => {
      for (const f of ui.frames()) {
        if (f !== frame && (await f.evaluate(() => document.body?.innerText.includes('Pay with card')).catch(() => false))) return f;
      }
      return null;
    },
    { what: 'the card frame inside the viewer' },
  );
  const card = await cardFrame.evaluate(() => {
    const number = document.getElementById('number');
    return { value: number?.value, masked: number?.getAttribute('data-nc-masked'), text: document.body.innerText, origin: self.origin };
  });
  t.check(
    "the card frame of another site shows inside the viewer, from the viewer's own origin in a sandbox, its fields masked",
    new URL(cardFrame.url()).origin === app.url && cardFrame.url().includes(`/view/${viewerToken}/s/`) && card.value === '••••••••' && card.masked === 'card' && card.origin === 'null',
    JSON.stringify({ url: cardFrame.url(), card }),
  );
  const elsewhere = [...requests, ...answered].filter((url) => /^https?:/.test(url) && new URL(url).origin !== app.url);
  t.check(
    'no request of the tab leaves the application, and the fixture hosts saw nothing',
    elsewhere.length === 0 && site.requests.length === fixtureSeen,
    JSON.stringify({ elsewhere: elsewhere.slice(0, 5), fixture: site.requests.slice(fixtureSeen, fixtureSeen + 5).map((r) => r.path) }),
  );
  const scriptless = await probe(frame);
  t.check('its origin is opaque: no script in it could reach the secret in the page\'s sessionStorage, which is there, or the page', unreachable(scriptless) && (await ui.evaluate((k) => sessionStorage.getItem(k), SECRET_KEY)) === h.SECRET, JSON.stringify(scriptless));
  t.check('the secret never left the page: no request of the viewer carried it', !responses.some((r) => r.url.includes(h.SECRET)) && !requests.some((url) => url.includes(h.SECRET)));

  const options = await ui.$$eval('[data-viewer-frames] option', (els) => els.map((el) => ({ value: el.value, label: el.textContent })));
  const cardOption = options.find((o) => o.label.includes('pay.example.test'));
  t.check('the frame switcher lists the top frame and the frames stitched into it', options[0]?.label.startsWith('Top frame: ') && Boolean(cardOption) && options.length >= 2, JSON.stringify(options));
  await ui.select('[data-viewer-frames]', cardOption?.value ?? '0');
  const alone = await ui.waitForFunction((v) => document.querySelector('[data-viewer-page]')?.getAttribute('src').includes('/s/') && document.querySelector('[data-viewer-frames]').value === v, { polling: 50, timeout: 5000 }, cardOption?.value ?? '0').then(() => viewerFrame(ui));
  const aloneText = await alone.frame.waitForSelector('#number', { timeout: 15_000 }).then(() => alone.frame.evaluate(() => document.body.innerText));
  t.check('choosing a frame shows it alone', /Pay with card/.test(aloneText), aloneText);
  // A token lasts 15 minutes: a frame chosen after that asks for a new one.
  const asksBefore = requests.filter((url) => url.includes('/view-token?')).length;
  await ui.evaluate(() => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + 16 * 60_000;
  });
  await ui.select('[data-viewer-frames]', '0');
  await viewerFrame(ui).then(({ frame: top }) => top.waitForSelector('#plain', { timeout: 15_000 }));
  t.check('a frame chosen once the token has expired is shown through a new one', requests.filter((url) => url.includes('/view-token?')).length === asksBefore + 1);
  await ui.click('[data-viewer-close]');
  await ui.waitForFunction(() => !document.querySelector('[data-viewer-page]'), { polling: 50, timeout: 5000 });

  await ui.click(`[data-view="${manualRow.n}"]`);
  const scrolledView = await viewerFrame(ui);
  await scrolledView.frame.waitForSelector('#nc-scroll', { timeout: 15_000 });
  const scrollTop = await h.waitFor(() => scrolledView.frame.evaluate(() => document.scrollingElement.scrollTop || null), { what: 'the frame scrolled', timeout: 5000 }).catch(() => 0);
  t.check('a snapshot opens at the scroll position it was taken at', Math.abs(scrollTop - SCROLLED) <= 2, `${scrollTop}`);
  await ui.click('[data-viewer-close]');
  await ui.click(`[data-view="${secondRow.n}"]`);
  const revisit = await viewerFrame(ui);
  await revisit.frame.waitForSelector('main', { timeout: 15_000 });
  await h.sleep(500);
  const teal = await revisit.frame.evaluate(() => getComputedStyle(document.querySelector('main')).color);
  t.check('a stylesheet revalidated with a 304 styles the page in the viewer', teal === 'rgb(0, 128, 128)', teal);
  await ui.click('[data-viewer-close]');

  t.section('event panel');
  await (await findText(ui, '[role=tab]', 'Timeline')).click();
  await ui.waitForSelector('[data-timeline]', { timeout: 15_000 });
  // The page's navigation, whose nearest snapshot and screenshot are those of its load.
  const navigateRow = rows.filter((row) => row.kind === 'navigate' && row.tab === tabId && row.t <= load.t).at(-1);
  const line = await ui.waitForFunction((n) => [...document.querySelectorAll('[data-timeline] > [role=listitem] > button')].find((b) => new RegExp(`\\be${n}\\b`).test(b.textContent)) ?? null, { polling: 50, timeout: 15_000 }, navigateRow.n);
  await line.asElement().click();
  const shot = await ui.waitForSelector('[data-panel=event] img[data-screenshot]', { timeout: 15_000 });
  await ui.waitForFunction((el) => el.complete && el.naturalWidth > 0, { polling: 50, timeout: 15_000 }, shot);
  const image = await shot.evaluate((el) => ({ src: el.src, w: el.naturalWidth, h: el.naturalHeight }));
  const blobs = await ui.evaluate(() => window.__blobs.map((b) => ({ ...b })));
  t.check(
    "an event's panel shows the nearest screenshot from a blob: URL, typed by the page as a WebP",
    image.src.startsWith('blob:') && image.w > 0 && image.h > 0 && blobs.some((b) => b.url === image.src && b.type === 'image/webp'),
    JSON.stringify({ image, blobs }),
  );
  await ui.click('[data-panel=event] [data-panel-view]');
  const panelView = await viewerFrame(ui, '[data-panel=event]');
  const inPanel = await panelView.frame.waitForSelector('#plain', { timeout: 15_000 }).then(() => panelView.handle.evaluate((el) => el.getAttribute('sandbox')));
  t.check('and the nearest snapshot, to view in the same sandbox', inPanel === '', JSON.stringify(inPanel));
  await line.asElement().click();
  await ui.waitForFunction(() => !document.querySelector('[data-panel=event]'), { polling: 50, timeout: 5000 });
  const revoked = await ui.evaluate((src) => window.__blobs.find((b) => b.url === src)?.revoked ?? null, image.src);
  t.check('and its URL is revoked when the panel goes', revoked === true, String(revoked));
  await ui.close();

  // --- a snapshot written to do harm ------------------------------------------------------
  t.section('hostile');
  const HOSTILE_ID = `20261030-090000-hostile-${token}`;
  const hostileSink = (prefix) => (what) => `${site.origin('cdn')}/api/sink?kind=${prefix}-${what}-${token}`;
  const sink = hostileSink('hostile');
  const stitchedDoc = `<!DOCTYPE html><meta charset="utf-8"><p id="stitched-text">Stitched frame</p><img src="${sink('stitched-image')}" onerror="document.documentElement.dataset.ran='stitched'"><script>document.documentElement.dataset.ran='stitched-script';new Image().src=${JSON.stringify(sink('stitched-script'))}</script>`;
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  // A quarter of a second of silence, mono, 8 kHz, 8 bits: a file any Chrome plays.
  const WAV = (() => {
    const samples = Buffer.alloc(2000, 0x80);
    const head = Buffer.alloc(44);
    head.write('RIFF', 0);
    head.writeUInt32LE(36 + samples.length, 4);
    head.write('WAVEfmt ', 8);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20);
    head.writeUInt16LE(1, 22);
    head.writeUInt32LE(8000, 24);
    head.writeUInt32LE(8000, 28);
    head.writeUInt16LE(1, 32);
    head.writeUInt16LE(8, 34);
    head.write('data', 36);
    head.writeUInt32LE(samples.length, 40);
    return Buffer.concat([head, samples]);
  })();
  const stored = {
    stitched: Buffer.from(stitchedDoc),
    part: Buffer.from('.part-styled { color: rgb(1, 2, 3) }'),
    png: PNG,
    wav: WAV,
    svg: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><a id="svg-file" href="${sink('svg-file')}"><rect width="20" height="20" fill="red"/></a></svg>`),
    api: Buffer.from(`{"token":"api-body-${token}"}`),
    pageBody: Buffer.from(`<!DOCTYPE html><p>another document ${token}</p>`),
    script: Buffer.from(`window.pwned = "${token}"`),
    otherDoc: Buffer.from(`<!DOCTYPE html><p>the other snapshot ${token}</p>`),
    otherPart: Buffer.from(`.other-${token} { color: red }`),
  };
  const hex = {};
  for (const [name, bytes] of Object.entries(stored)) hex[name] = sha(bytes);
  const hostileDoc = (s) => hostileDocument({ sink: s, own: app.url, stitched: hex.stitched, part: hex.part, png: hex.png, page: `Page ${token}` });
  stored.doc = Buffer.from(hostileDoc(sink));
  hex.doc = sha(stored.doc);
  const ref = (name, mimeType, extra = {}) => ({ mimeType, ...extra, _blob: { digest: `sha256:${hex[name]}`, bytes: stored[name].length } });
  const HOSTILE_EVENT = {
    id: 'hostile.1',
    kind: 'snapshot',
    t: Date.now(),
    tab: 1,
    top: true,
    url: 'https://blog.example.test/hostile',
    reason: 'manual',
    title: 'Hostile',
    nodes: 60,
    bytes: stored.doc.length,
    detail: {
      viewport: { w: 900, h: 700, dpr: 1, x: 0, y: 0 },
      doc: ref('doc', 'text/html'),
      frames: [{ path: [0], url: 'https://pay.example.test/stitched', doc: ref('stitched', 'text/html') }],
      parts: [ref('part', 'text/css')],
      resources: [
        { url: 'https://blog.example.test/assets/dot.png', ...ref('png', 'image/png') },
        { url: 'https://blog.example.test/assets/logo.svg', ...ref('svg', 'image/svg+xml') },
        { url: 'https://blog.example.test/media/tone.wav', ...ref('wav', 'audio/wav') },
        { url: 'https://blog.example.test/proxy?u=https://cdn.example.test/dot.png', ...ref('png', 'image/png') },
        { url: 'https://blog.example.test//assets/dot.png', ...ref('png', 'image/png') },
        { url: 'https://blog.example.test/assets/', ...ref('png', 'image/png') },
        { url: 'https://blog.example.test/api/secrets?id=1', ...ref('api', 'application/json') },
        { url: 'https://blog.example.test/other-page', ...ref('pageBody', 'text/html') },
        { url: 'https://blog.example.test/app.js', ...ref('script', 'text/javascript') },
      ],
    },
  };
  const OTHER_EVENT = { id: 'hostile.2', kind: 'snapshot', t: Date.now() + 1, tab: 1, top: true, url: 'https://blog.example.test/other', reason: 'manual', detail: { doc: ref('otherDoc', 'text/html'), parts: [ref('otherPart', 'text/css')] } };
  const ingest = async (body) => {
    const res = await fetch(`${app.url}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': h.SECRET }, body: JSON.stringify({ project: PROJECT, captureId: HOSTILE_ID, ...body }) });
    if (!res.ok) throw new Error(`${body.op}: ${res.status} ${await res.text()}`);
  };
  for (const [name, bytes] of Object.entries(stored)) {
    await ingest({ op: 'blob', digest: `sha256:${hex[name]}`, bytes: bytes.length, ...(name === 'png' || name === 'wav' ? { data: bytes.toString('base64') } : { text: bytes.toString('utf8') }) });
  }
  await ingest({ op: 'start', label: 'hostile snapshot', startedAt: new Date().toISOString() });
  await ingest({ op: 'chunk', seq: 1, entries: [], pages: [], events: [HOSTILE_EVENT] });
  await ingest({ op: 'chunk', seq: 2, entries: [], pages: [], events: [OTHER_EVENT] });
  await ingest({ op: 'finish', entries: 0, chunks: 2 });

  const hostile = await openUi('hostile snapshot');
  const hostileSeen = () => site.requests.filter((r) => r.path.includes('kind=hostile-')).map((r) => r.path);
  await (await findText(hostile.ui, '[role=tab]', 'Snapshots')).click();
  await hostile.ui.waitForSelector('[data-view]', { timeout: 15_000 });
  const answeredBefore = hostile.answered.length;
  await hostile.ui.click('[data-view]');
  const shown = await viewerFrame(hostile.ui);
  await shown.frame.waitForSelector('#heading', { timeout: 15_000 });
  const docUrl = shown.frame.url();
  // Past the refresh and whatever else would fire by itself, the animation's second among them.
  await h.sleep(1500);
  const before = await probe(shown.frame);
  t.check('no script or handler ran, and the frame cannot reach the page or the secret', unreachable(before), JSON.stringify(before));
  const inFrame = await shown.frame.evaluate(() => ({
    refresh: document.querySelectorAll('meta[http-equiv]').length,
    hrefs: [...document.querySelectorAll('a,area')].filter((el) => el.hasAttribute('href') || el.hasAttribute('xlink:href')).length,
    moved: document.querySelectorAll('[data-nc-live-href]').length,
    styled: getComputedStyle(document.getElementById('part-styled')).color,
    ownImage: document.getElementById('own-image').naturalWidth,
    ownSvg: document.getElementById('own-svg').naturalWidth,
    redirected: ['proxied-image', 'doubled-image', 'slash-image'].map((id) => document.getElementById(id).naturalWidth),
    baseHref: document.baseURI,
  }));
  t.check(
    "the viewer serves it with no refresh and no live link, and what is the event's own still loads: its part, and an image of its map",
    inFrame.refresh === 0 && inFrame.hrefs === 0 && inFrame.moved === 6 + BEHIND_LINKS.length && inFrame.styled === 'rgb(1, 2, 3)' && inFrame.ownImage > 0 && inFrame.ownSvg > 0,
    JSON.stringify(inFrame),
  );
  t.check('and a resource whose URL Next.js redirects, as one with a URL in its query, is found where the redirect sends the frame', inFrame.redirected.every((w) => w > 0), JSON.stringify(inFrame.redirected));
  const played = await h
    .waitFor(() => shown.frame.evaluate(() => { const el = document.getElementById('own-audio'); return el.readyState >= 1 && el.duration > 0 ? { state: el.readyState, duration: el.duration, error: el.error?.code ?? null } : null; }), { what: 'the audio of its map', timeout: 10_000 })
    .catch(() => null);
  const mediaLoads = hostile.responses.filter((r) => r.url.endsWith('/media/tone.wav'));
  t.check(
    'a media file of its map plays in the sandbox, a media element\'s request answered from the token\'s path, as a 200 with its bytes for one that asks for a range',
    played !== null && Math.abs(played.duration - 0.25) < 0.05 && mediaLoads.length > 0 && mediaLoads.every((r) => r.status === 200 && r.headers['content-type'] === 'audio/wav'),
    JSON.stringify({ played, mediaLoads: mediaLoads.map((r) => [r.status, r.headers['content-type'], r.type]) }),
  );
  t.check('<base> changes nothing: base-uri refuses it', inFrame.baseHref === docUrl.split('#')[0] || inFrame.baseHref === docUrl, inFrame.baseHref);

  // Every link, by a real click at its place on the screen.
  const pagesBeforeLinks = (await browser.pages()).length;
  for (const id of ['link', 'relative', 'js-link', 'blank', 'svg-link', 'animated', ...BEHIND_LINKS]) {
    const el = await shown.frame.$(`#${id}`);
    await el.click({ delay: 10 });
    await h.sleep(120);
  }
  await (await shown.frame.$('#mapped')).click();
  await h.sleep(300);
  const pagesAfterLinks = (await browser.pages()).length;
  t.check(
    'clicking its links does nothing: the frame stays on its document, and no tab opens',
    shown.frame.url() === docUrl && pagesAfterLinks === pagesBeforeLinks,
    JSON.stringify({ frame: shown.frame.url(), pages: [pagesBeforeLinks, pagesAfterLinks], seen: hostileSeen() }),
  );
  for (const id of ['send', 'get-send', 'js-send']) {
    await (await shown.frame.$(`#${id}`)).click({ delay: 10 });
    await h.sleep(120);
  }
  await shown.frame.evaluate(() => {
    for (const id of ['form', 'get-form']) {
      document.getElementById(id).submit();
      document.getElementById(id).requestSubmit();
    }
  });
  await h.sleep(500);
  t.check('nor do its forms, clicked or submitted by script', shown.frame.url() === docUrl, shown.frame.url());
  const stitchedFrame = await h.waitFor(
    async () => {
      for (const f of hostile.ui.frames()) {
        if (f !== shown.frame && (await f.evaluate(() => Boolean(document.getElementById('stitched-text'))).catch(() => false))) return f;
      }
      return null;
    },
    { what: 'the stitched frame' },
  );
  const stitched = await probe(stitchedFrame);
  t.check('the frame stitched into it shows, and runs nothing either', unreachable(stitched) && stitchedFrame.url().endsWith(`/s/${hex.stitched}`), JSON.stringify(stitched));
  const srcdocFrame = hostile.ui.frames().find((f) => f.url() === 'about:srcdoc');
  const srcdoc = srcdocFrame ? await probe(srcdocFrame) : null;
  t.check('nor does a srcdoc frame', srcdoc === null || unreachable(srcdoc), JSON.stringify(srcdoc));
  const viewPrefix = `${app.url}${new URL(docUrl).pathname.split('/').slice(0, 3).join('/')}/`;
  // Chrome's own error page, for each frame it refused, answers from data: URLs.
  const reached = hostile.answered.slice(answeredBefore).filter((url) => /^https?:/.test(url) && !url.startsWith(`${app.url}/view-token?`));
  const notOwn = reached.filter((url) => !url.startsWith(viewPrefix));
  t.check(
    "all that answered in the tab is the token's own paths: nothing of another site, the application or its API, in a frame or otherwise",
    reached.length > 0 && notOwn.length === 0,
    JSON.stringify({ reached: reached.length, notOwn: notOwn.slice(0, 5) }),
  );
  const frameUrls = hostile.ui.frames().map((f) => f.url());
  t.check(
    'no frame loaded another document: not another site, the application, its API or data:',
    !frameUrls.some((url) => /api\/sink|\/api\/ingest|^data:/.test(url)) && frameUrls.filter((url) => url.endsWith('/captures')).length === 1,
    JSON.stringify(frameUrls),
  );
  t.check('the page is as it was: nothing posted to it, nothing written into it, not navigated', await hostile.ui.evaluate(() => window.__messages.length === 0 && !document.body.dataset.pwned && location.pathname === '/captures'));
  t.check('no request reached a fixture host, for anything it tried', hostileSeen().length === 0, JSON.stringify(hostileSeen().slice(0, 10)));
  await hostile.ui.close();

  // The document alone in a tab: nothing of the iframe's attributes helps.
  const direct = await h.openPage(browser);
  const directSrc = docUrl;
  const directRes = await direct.goto(directSrc);
  await direct.waitForSelector('#heading', { timeout: 15_000 });
  await h.sleep(1500);
  const alonePolicy = directRes.headers()['content-security-policy'] ?? '';
  const aloneProbe = await probe(direct.mainFrame());
  t.check('opened as a tab of its own, the header alone makes it a sandbox: an opaque origin, nothing run', alonePolicy.startsWith('sandbox; ') && aloneProbe.origin === 'null' && aloneProbe.ran === null && aloneProbe.session === 'SecurityError' && aloneProbe.local === 'SecurityError', JSON.stringify(aloneProbe));
  await (await direct.$('#link')).click({ delay: 10 });
  await h.sleep(200);
  await (await direct.$('#send')).click({ delay: 10 });
  await h.sleep(500);
  t.check('its links and forms do nothing, and no request reaches a fixture host', direct.url() === directSrc && hostileSeen().length === 0, JSON.stringify({ url: direct.url(), seen: hostileSeen().slice(0, 10) }));
  await direct.close();

  // A resource alone in a tab: an SVG is a document, whose links no policy stops.
  const svgTab = await h.openPage(browser, site.url('/blank'));
  const downloads = await browser.target().createCDPSession();
  await downloads.send('Browser.setDownloadBehavior', { behavior: 'deny' });
  await svgTab.goto(new URL('../w/https/blog.example.test/assets/logo.svg', docUrl).href).catch(() => null);
  await h.sleep(500);
  const svgShown = await svgTab.evaluate(() => document.documentElement.localName === 'svg' || document.querySelectorAll('a').length > 0);
  await downloads.send('Browser.setDownloadBehavior', { behavior: 'default' });
  await downloads.detach();
  t.check('an SVG of the resource map opened as a tab of its own is not shown, so none of its links can be clicked', !svgShown);
  await svgTab.close();

  // The same document with nothing in its way: so that the checks above mean something.
  const control = await h.openPage(browser, site.url('/blank'));
  const controlDoc = hostileDoc(hostileSink('control'));
  await control.setContent(controlDoc).catch(() => {});
  // Of its two refreshes, a browser follows the last.
  const wanted = ['script', 'fetch', 'img-error', 'css', 'import', 'background', 'selector', 'image', 'frame', 'quoted-refresh'];
  const controlSeen = () => site.requests.filter((r) => r.path.includes('kind=control-')).map((r) => /kind=control-([a-z-]+?)-sv-/.exec(r.path)?.[1] ?? r.path);
  const hit = await h
    .waitFor(() => wanted.every((what) => controlSeen().includes(what)), { what: 'every attempt, opened with nothing in its way', timeout: 10_000 })
    .then(() => true, () => false);
  t.check('opened with nothing in its way, the same document reaches the fixture host every way the checks above look for', hit, JSON.stringify({ missing: wanted.filter((w) => !controlSeen().includes(w)), seen: [...new Set(controlSeen())] }));
  // Not waited for: the page may be on its way to where it sent itself.
  control.close().catch(() => {});
  // And each of the links hidden from a scan of the text is a link, to a browser.
  const behind = await h.openPage(browser, site.url('/blank'));
  await behind.setContent(`<!DOCTYPE html><meta charset="utf-8">${linksBehind((what) => `/sink-${what}`).replace(/<meta http-equiv[^>]*>/, '')}`);
  const liveBehind = await behind.evaluate((ids) => ids.filter((id) => document.getElementById(id)?.matches('a[href]') !== true), BEHIND_LINKS);
  t.check('opened with nothing in its way, each link behind a comment, raw text or a quote is live', liveBehind.length === 0, JSON.stringify(liveBehind));
  await behind.close();

  // --- a token ----------------------------------------------------------------------------
  t.section('token');
  const asked = await fetch(`${app.url}/view-token?${new URLSearchParams({ project: PROJECT, id: HOSTILE_ID, seq: '1', event: HOSTILE_EVENT.id })}`, { headers: { 'x-netcapture-secret': h.SECRET } });
  const grant = await asked.json();
  const noSecret = await fetch(`${app.url}/view-token?${new URLSearchParams({ project: PROJECT, id: HOSTILE_ID, seq: '1', event: HOSTILE_EVENT.id })}`);
  const wrongSecret = await fetch(`${app.url}/view-token?${new URLSearchParams({ project: PROJECT, id: HOSTILE_ID, seq: '1', event: HOSTILE_EVENT.id })}`, { headers: { 'x-netcapture-secret': `${h.SECRET}x` } });
  t.check('a token is given for the secret alone, and says when it expires, 15 minutes on', asked.status === 200 && noSecret.status === 401 && wrongSecret.status === 401 && Math.abs(Date.parse(grant.expires) - Date.now() - 900_000) < 30_000, JSON.stringify({ status: asked.status, noSecret: noSecret.status, wrong: wrongSecret.status, expires: grant.expires }));
  const claims = { project: PROJECT, id: HOSTILE_ID, seq: 1, event: HOSTILE_EVENT.id };
  const exp = Number(Buffer.from(grant.token.split('.')[0], 'base64url').toString().split('|').at(-1));
  t.check('the token is what the design says: HMAC-SHA-256 under an HKDF of the secret, and holds nothing of it', grant.token === tokenBy(h.SECRET, { ...claims, exp }) && !grant.token.includes(h.SECRET) && !Buffer.from(grant.token.split('.')[0], 'base64url').toString().includes(h.SECRET), grant.token);
  // In the browser, as whoever holds the link: a tab of the application's origin, with no secret.
  const reader = await h.openPage(browser, `${app.url}/`);
  const statusOf = (paths) =>
    reader.evaluate(async (list) => {
      const out = {};
      for (const path of list) out[path] = (await fetch(path, { credentials: 'omit' })).status;
      return out;
    }, paths);
  const at = (name, rest) => `/view/${name}/${rest}`;
  const good = grant.token;
  const allowed = await statusOf([at(good, `s/${hex.doc}`), at(good, `s/${hex.stitched}`), at(good, `b/${hex.part}.css`), at(good, 'w/https/blog.example.test/assets/dot.png')]);
  const refused = await statusOf([
    at(good, 'w/https/blog.example.test/api/secrets%3Fid=1'),
    at(good, 'w/https/blog.example.test/api/secrets?id=1'),
    at(good, 'w/https/blog.example.test/other-page'),
    at(good, 'w/https/blog.example.test/app.js'),
    at(good, `s/${hex.otherDoc}`),
    at(good, `b/${hex.otherPart}.css`),
    at(good, `b/${hex.api}.json`),
    at(good, `s/${hex.api}`),
    at(good, `b/${hex.pageBody}.html`),
    at(good, `w/${hex.api}`),
    at(good, 'w/../s/x'),
  ]);
  t.check("a token reads its event's documents, parts and mapped image", Object.values(allowed).every((s) => s === 200), JSON.stringify(allowed));
  t.check("and no API body, document or script its map names, nor another event's blobs, nor any other path", Object.values(refused).every((s) => s === 404), JSON.stringify(refused));
  const now = Math.floor(Date.now() / 1000);
  const made = (over, secret = h.SECRET) => tokenBy(secret, { ...claims, exp: now + 600, ...over });
  const fresh = made({});
  const swapped = `${Buffer.from(`${PROJECT}|${HOSTILE_ID}|2|${OTHER_EVENT.id}|${now + 600}`).toString('base64url')}.${fresh.split('.')[1]}`;
  const byHand = await statusOf([at(fresh, `s/${hex.doc}`)]);
  const notGood = {
    expired: at(made({ exp: now - 1 }), `s/${hex.doc}`),
    altered: at(`${good.slice(0, -1)}${good.endsWith('A') ? 'B' : 'A'}`, `s/${hex.doc}`),
    otherSecret: at(made({}, `${h.SECRET}-other`), `s/${hex.doc}`),
    swapped: at(swapped, `s/${hex.otherDoc}`),
    tooLong: at(made({ exp: now + 7200 }), `s/${hex.doc}`),
    otherEvent: at(made({ seq: 2, event: OTHER_EVENT.id }), `s/${hex.doc}`),
  };
  const notGoodStatus = await statusOf(Object.values(notGood));
  t.check('one made by the test\'s own HKDF and HMAC is accepted, which pins the format', Object.values(byHand)[0] === 200, JSON.stringify(byHand));
  t.check(
    'an expired token, one altered, one of another secret, one with another payload under this MAC and one that lasts too long are refused, and one for another event reads only that event',
    Object.entries(notGood).every(([name, path]) => notGoodStatus[path] === (name === 'otherEvent' ? 404 : 403)),
    JSON.stringify(Object.fromEntries(Object.entries(notGood).map(([name, path]) => [name, notGoodStatus[path]]))),
  );
  await reader.close();
  // A new secret, the same data.
  await app.stop();
  app = await h.startApp({ dataDir, env: { ...FEATURES, NETCAPTURE_SECRET: `${h.SECRET}-rotated` } });
  const afterRotation = await fetch(`${app.url}/view/${good}/s/${hex.doc}`);
  const rotatedGrant = await fetch(`${app.url}/view-token?${new URLSearchParams({ project: PROJECT, id: HOSTILE_ID, seq: '1', event: HOSTILE_EVENT.id })}`, { headers: { 'x-netcapture-secret': `${h.SECRET}-rotated` } }).then((r) => r.json());
  const rotatedDoc = await fetch(`${app.url}/view/${rotatedGrant.token}/s/${hex.doc}`);
  t.check('rotating the secret revokes every token: the old one is refused, one of the new secret reads', afterRotation.status === 403 && rotatedDoc.status === 200, JSON.stringify([afterRotation.status, rotatedDoc.status]));
  await app.stop();

  // --- a view origin ----------------------------------------------------------------------
  t.section('view origin');
  let viewOrigin = null;
  app = await h.startApp({
    dataDir,
    env: (port) => {
      viewOrigin = `http://view.example.test:${port}`;
      return { ...FEATURES, NETCAPTURE_VIEW_ORIGIN: viewOrigin };
    },
  });
  const caps = await (await fetch(`${app.url}/api/ingest`)).json();
  const pageHeaders = await fetch(`${app.url}/captures`);
  t.check('the handshake names the view origin, and a page may frame it', caps.viewOrigin === viewOrigin && (pageHeaders.headers.get('content-security-policy') ?? '').includes(`frame-src 'self' ${viewOrigin};`), JSON.stringify({ viewOrigin: caps.viewOrigin }));
  const onOrigin = await openUi('viewer walk');
  await (await findText(onOrigin.ui, '[role=tab]', 'Snapshots')).click();
  await onOrigin.ui.waitForSelector(`[data-view="${loadRow.n}"]`, { timeout: 15_000 });
  await onOrigin.ui.click(`[data-view="${loadRow.n}"]`);
  const elsewhereView = await viewerFrame(onOrigin.ui);
  await elsewhereView.frame.waitForSelector('#plain', { timeout: 15_000 });
  await h.sleep(800);
  const originSrc = await elsewhereView.handle.evaluate((el) => el.getAttribute('src'));
  const originToken = /\/view\/([^/]+)\/s\//.exec(originSrc)?.[1] ?? '';
  const originDoc = onOrigin.responses.find((r) => r.type === 'document');
  const originColor = await elsewhereView.frame.evaluate(() => getComputedStyle(document.getElementById('plain')).color);
  t.check(
    'the viewer is served from it, with a policy that names it, and the snapshot is styled',
    originSrc.startsWith(`${viewOrigin}/view/`) && originDoc?.headers['content-security-policy'] === viewPolicy(viewOrigin, originToken) && originColor === 'rgb(128, 128, 128)',
    JSON.stringify({ src: originSrc, color: originColor }),
  );

  // A capture of every tab, with a tab showing the viewer alone, and a recorded page that frames and calls it.
  const docOnOrigin = `${viewOrigin}/view/${originToken}/s/${originSrc.split('/s/')[1].replace('#nc-scroll', '')}`;
  await onOrigin.ui.close();
  await ext.setSettings({ serverBase: app.url, ingestSecret: h.SECRET, project: PROJECT, scope: 'all-tabs' });
  await ext.chooseRecording({ preset: 'network' });
  const viewTab = await h.openPage(browser, docOnOrigin);
  const viewTabId = await ext.tabIdOf(viewTab);
  const recorded = await h.openPage(browser, site.url(`/blank?token=${token}-view`));
  const recordedId = await ext.tabIdOf(recorded);
  const attaches = await ext.evaluate(() => {
    const rec = (globalThis.__attaches = []);
    const dbg = chrome.debugger;
    const attach = dbg.attach;
    dbg.attach = function (target, ...rest) {
      rec.push(target?.tabId ?? null);
      return attach.call(dbg, target, ...rest);
    };
    return dbg.attach !== attach;
  });
  const recording = await ext.startCapture({ label: 'view origin', project: PROJECT });
  const originCapture = recording.state.captureId;
  await ext.waitForAttached([recordedId]);
  await recorded.evaluate((url) => {
    const frame = document.createElement('iframe');
    frame.src = url;
    document.body.append(frame);
    return new Promise((resolve) => (frame.onload = resolve));
  }, docOnOrigin);
  await recorded.evaluate((url) => fetch(url, { mode: 'no-cors' }).then(() => 1, () => 0), docOnOrigin);
  const elsewhereUrl = site.url(`/blank?token=${token}-after`);
  await recorded.evaluate((url) => fetch(url).then((r) => r.text()), elsewhereUrl);
  // And a recorded tab that goes there is let go.
  const going = await h.openPage(browser, site.url('/blank'));
  const goingId = await ext.tabIdOf(going);
  await ext.waitForAttached([recordedId, goingId]);
  await going.goto(docOnOrigin);
  const goneFrom = await h.waitFor(async () => !(await ext.attachedTabs()).some((tab) => tab.tabId === goingId), { what: 'the tab let go' }).then(() => true, () => false);
  await ext.stopCapture();
  const attachedTabs = await ext.evaluate(() => [...globalThis.__attaches]);
  const originHar = await h.cliGetHar(originCapture, { url: app.url, project: PROJECT });
  const originUrls = originHar.log.entries.map((e) => e.request.url);
  t.check('a tab showing the view origin is never attached', attaches === true && !attachedTabs.includes(viewTabId) && attachedTabs.includes(recordedId), JSON.stringify({ attachedTabs, viewTabId, recordedId }));
  t.check(
    'no frame of it, request to it or tab that goes there is in the capture, and the page around them is',
    goneFrom && originUrls.some((url) => url.includes(`${token}-after`)) && !originUrls.some((url) => url.includes('view.example.test')) && !JSON.stringify(originHar).includes(originToken),
    JSON.stringify(originUrls.filter((url) => url.includes('view.example.test')).slice(0, 5)),
  );

  // Page activity on every site: no agent runs there, in real Chrome, whose
  // match patterns hold two origins with their ports here, and nothing done
  // there is recorded, where what is done in the other tab is.
  await ext.chooseRecording({ preset: 'light' });
  await recorded.bringToFront();
  await ext.sendMessage({ type: 'start', label: 'view origin agent', project: PROJECT, pages: 'all' });
  const agentCapture = (await ext.status()).captureId;
  const scripts = await ext.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  await viewTab.bringToFront();
  await viewTab.mouse.click(30, 30);
  await h.sleep(300);
  await recorded.bringToFront();
  await h.sleep(300);
  await recorded.mouse.click(30, 30);
  await ext.waitForEvent((e) => e.kind === 'click' && e.tab === recordedId, { server: app, project: PROJECT, what: 'the click in the recorded tab', timeout: 30_000 });
  await ext.stopCapture();
  const agentEvents = (await (await fetch(`${app.url}/api/captures/${agentCapture}?project=${PROJECT}&view=events`, { headers: { 'x-netcapture-secret': h.SECRET } })).json()).events;
  t.check(
    'the agent is registered off the view origin as well as the server, and nothing done on it is recorded, with page activity on every site',
    h.canonical(scripts[0]?.excludeMatches ?? []) === h.canonical([`${app.url}/*`, `${viewOrigin}/*`]) && agentEvents.some((e) => e.kind === 'click' && e.tab === recordedId) && !agentEvents.some((e) => e.tab === viewTabId || String(e.url ?? '').includes('view.example.test')),
    JSON.stringify({ excludes: scripts[0]?.excludeMatches, kinds: agentEvents.map((e) => [e.kind, e.tab]).slice(0, 12) }),
  );
  await ext.chooseRecording({ preset: 'network' });

  // A Start with no popup that asked, of a server slow to answer: no word on
  // the view origin yet, a tab showing it with a live token in its URL.
  await going.close();
  await viewTab.close();
  const slow = await slowHandshake(app.url, 1500);
  await ext.setSettings({ serverBase: slow.url, ingestSecret: h.SECRET, project: PROJECT, scope: 'all-tabs' });
  await ext.evaluate(() => chrome.storage.local.remove('serverFeatures'));
  const heldTab = await h.openPage(browser, docOnOrigin);
  const heldTabId = await ext.tabIdOf(heldTab);
  await ext.evaluate(() => void (globalThis.__attaches.length = 0));
  const heldCapture = (await ext.startCapture({ label: 'no word yet', project: PROJECT, via: 'message' })).state.captureId;
  await ext.waitForAttached([recordedId]);
  await ext.stopCapture({ via: 'message' });
  const heldAttaches = await ext.evaluate(() => [...globalThis.__attaches]);
  const heldHar = await h.cliGetHar(heldCapture, { url: app.url, project: PROJECT });
  t.check(
    'Start waits for a slow handshake when it has no word on the view origin, so that a tab showing it is never attached, and nothing of it is in the capture',
    !heldAttaches.includes(heldTabId) && heldAttaches.includes(recordedId) && !JSON.stringify(heldHar).includes(originToken),
    JSON.stringify({ heldAttaches, heldTabId, entries: heldHar.log.entries.length, pages: heldHar.log.pages.length }),
  );

  // An origin added after the last word from the server: the tab is attached,
  // and let go, and what was recorded of it taken back.
  await ext.setSettings({ serverFeatures: { serverBase: slow.url, features: ['policy', 'events', 'blobs'], maxChunkBytes: null, viewOrigin: null, at: Date.now() } });
  await ext.evaluate(() => void (globalThis.__attaches.length = 0));
  const lateCapture = (await ext.startCapture({ label: 'word out of date', project: PROJECT, via: 'message' })).state.captureId;
  const lateGone = await h.waitFor(async () => !(await ext.attachedTabs()).some((tab) => tab.tabId === heldTabId), { what: 'the tab let go once the handshake named the origin' }).then(() => true, () => false);
  await ext.stopCapture({ via: 'message' });
  const lateAttaches = await ext.evaluate(() => [...globalThis.__attaches]);
  const lateHar = await h.cliGetHar(lateCapture, { url: app.url, project: PROJECT });
  t.check(
    'a view origin the last word did not name is let go of when a handshake names it, and what was recorded there is taken back, its token with it',
    lateAttaches.includes(heldTabId) && lateGone && !JSON.stringify(lateHar).includes(originToken) && !lateHar.log.entries.some((e) => e.request.url.includes('view.example.test')) && !lateHar.log.pages.some((p) => String(p.title).includes('view.example.test')),
    JSON.stringify({ lateAttaches, lateGone, pages: lateHar.log.pages.map((p) => p.title) }),
  );
  await heldTab.close();
  await slow.stop();
  await app.stop();

  // --- blobs turned off ----------------------------------------------------------------------
  t.section('blobs turned off');
  app = await h.startApp({ dataDir, env: { NETCAPTURE_FEATURES: 'policy,events' } });
  const offCaps = await (await fetch(`${app.url}/api/ingest`)).json();
  const off = await openUi('viewer walk');
  await (await findText(off.ui, '[role=tab]', 'Timeline')).click();
  await off.ui.waitForSelector('[data-timeline]', { timeout: 15_000 });
  const offLine = await off.ui.waitForFunction((n) => [...document.querySelectorAll('[data-timeline] > [role=listitem] > button')].find((b) => new RegExp(`\\be${n}\\b`).test(b.textContent)) ?? null, { polling: 50, timeout: 15_000 }, navigateRow.n);
  await offLine.asElement().click();
  await off.ui.waitForSelector('[data-panel=event] [data-panel-snapshot]', { timeout: 15_000 });
  await h.sleep(1000);
  const offPanel = await off.ui.evaluate(() => {
    const panel = document.querySelector('[data-panel=event]');
    return { view: panel.querySelectorAll('[data-panel-view]').length, images: panel.querySelectorAll('img').length, notes: panel.querySelectorAll('[data-panel-no-blobs]').length };
  });
  t.check(
    'on a server that stopped serving blobs, the event panel says so, with no screenshot to show and no View, and asks for no blob, which such a server answers with the whole HAR',
    !offCaps.views.includes('blob') && offPanel.view === 0 && offPanel.images === 0 && offPanel.notes === 2 && !off.requests.some((url) => url.includes('view=blob')),
    JSON.stringify({ views: offCaps.views, offPanel, asked: off.requests.filter((url) => url.includes('view=blob')).slice(0, 3) }),
  );
  await off.ui.close();
});
