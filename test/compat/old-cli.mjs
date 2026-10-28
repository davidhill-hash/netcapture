// Compatibility: the CLI of release 1.0.0 reads and writes captures on the
// servers in this checkout, the reference server and the application.
//
//   npm run build && node test/compat/old-cli.mjs
//
// The capture is uploaded the way the extension in this checkout uploads
// one, by its own upload client (extension/upload.js, which runs under Node):
// a start, with a policy, which both servers keep, two gzipped chunks, a
// third with events and no entries, which both servers keep under the events
// feature, and a finish with the number of events. Release 1.0.0's CLI,
// exported from its git tag, then lists it, indexes it, reads an entry,
// searches it, downloads it as a HAR, which must be valid and carry every
// body inline, the policy and the events, and imports that HAR again as a
// new capture. Its index and search are streamed now, with their
// totals after the rows, which a reader of 1.0.0 must not notice. Needs the
// application built; no browser.
//
// Each server is also run with the blobs feature listed, and the capture
// uploaded to it with its bodies stored as blobs, a JSON response, a POST's
// body and an image, as a client of a later release stores them: release
// 1.0.0's entry and get must still read every body whole, as the server
// puts them back, and its import of that HAR, whose bodies are inline beside
// their `_blob`, must upload them inline. Its search, which asks for no
// blob, finds what the URLs and the inline bodies hold.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Uploader } from '../../extension/upload.js';
import * as h from '../e2e/lib/index.mjs';

const PROJECT = 'acme-shop';
const IMPORTED = 'blog';
/** The settings pinned for the capture, as a later extension sends them. */
const POLICY = { v: 1, preset: 'network', bodies: 'text', pages: ['shop.example.com'] };
/** Page activity, as a later extension sends it to a server with the events feature. */
const EVENTS = [
  { id: 'q7m2xa.1', kind: 'navigate', t: Date.UTC(2026, 9, 15, 12, 0, 1), tab: 1, top: true, url: 'https://shop.example.com/cart', how: 'load' },
  { id: 'q7m2xa.2', kind: 'click', t: Date.UTC(2026, 9, 15, 12, 0, 2), tab: 1, top: true, detail: { target: { role: 'button', name: 'Checkout' } } },
];

/** A small capture of the kinds of entry the extension records. */
function sampleCapture(token) {
  const at = (s) => new Date(Date.UTC(2026, 9, 15, 12, 0, s)).toISOString();
  const json = JSON.stringify({ token, items: [{ id: 1, name: 'alpha' }] });
  const base = (n, url, method, mimeType, content, extra = {}) => ({
    pageref: 'page_compat_1',
    startedDateTime: at(n),
    time: 10 + n,
    request: {
      method,
      url,
      httpVersion: 'HTTP/1.1',
      headers: [{ name: 'Host', value: 'shop.example.com' }],
      queryString: [],
      cookies: [],
      headersSize: -1,
      bodySize: 0,
    },
    response: {
      status: 200,
      statusText: 'OK',
      httpVersion: 'HTTP/1.1',
      headers: [{ name: 'Content-Type', value: mimeType }],
      cookies: [],
      content: { mimeType, ...content },
      redirectURL: '',
      headersSize: -1,
      bodySize: content.size ?? -1,
    },
    cache: {},
    timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 5, receive: 1 },
    _tabId: 1,
    ...extra,
  });
  const entries = [
    base(
      1,
      `https://shop.example.com/cart?token=${token}`,
      'GET',
      'text/html',
      { size: 45, text: `<!doctype html><title>cart ${token}</title>` },
      { _resourceType: 'Document' },
    ),
    base(
      2,
      `https://shop.example.com/api/items.json?token=${token}`,
      'GET',
      'application/json',
      { size: json.length, text: json },
      { _resourceType: 'Fetch' },
    ),
    {
      ...base(3, 'https://shop.example.com/api/checkout', 'POST', 'application/json', { size: 11, text: '{"ok":true}' }, { _resourceType: 'XHR' }),
      request: {
        method: 'POST',
        url: 'https://shop.example.com/api/checkout',
        httpVersion: 'HTTP/1.1',
        headers: [],
        queryString: [],
        cookies: [],
        headersSize: -1,
        bodySize: 20,
        postData: { mimeType: 'application/json', text: `{"cart":"${token}"}` },
      },
    },
    base(
      4,
      'https://shop.example.com/logo.png',
      'GET',
      'image/png',
      { size: 8, text: 'iVBORw0KGgo=', encoding: 'base64' },
      { _resourceType: 'Image' },
    ),
    {
      ...base(5, `wss://shop.example.com/live?token=${token}`, 'GET', 'x-unknown', { size: 0 }, { _resourceType: 'WebSocket' }),
      response: {
        status: 101,
        statusText: 'Switching Protocols',
        httpVersion: 'HTTP/1.1',
        headers: [],
        cookies: [],
        content: { size: 0, mimeType: 'x-unknown' },
        redirectURL: '',
        headersSize: -1,
        bodySize: -1,
      },
      _webSocketMessages: [
        { type: 'send', time: Date.parse(at(5)) / 1000, opcode: 1, data: `hello ${token}` },
        { type: 'receive', time: Date.parse(at(5)) / 1000 + 0.01, opcode: 1, data: `echo:hello ${token}` },
      ],
    },
  ];
  const pages = [{ id: 'page_compat_1', startedDateTime: at(1), title: `https://shop.example.com/cart?token=${token}`, pageTimings: {} }];
  return { entries, pages };
}

/**
 * `entries` with the bodies of the JSON response, the POST and the image
 * uploaded as blobs and referred to, as a client of a later release stores
 * them on a server with the blobs feature.
 */
async function asBlobs(uploader, captureId, entries) {
  const out = JSON.parse(JSON.stringify(entries));
  const holders = [out[1].response.content, out[2].request.postData, out[3].response.content];
  for (const holder of holders) {
    const base64 = holder.encoding === 'base64';
    const bytes = Buffer.from(holder.text, base64 ? 'base64' : 'utf8');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const reply = await uploader.post({ op: 'blob', captureId, project: PROJECT, digest, bytes: bytes.length, ...(base64 ? { data: bytes.toString('base64') } : { text: holder.text }) });
    if (reply?.digest !== digest) throw new Error(`the server did not keep a blob: ${JSON.stringify(reply)}`);
    holder._blob = { digest, bytes: bytes.length };
    delete holder.text;
  }
  return out;
}

async function upload(server, captureId, label, { entries, pages }, { blobs = false } = {}) {
  const uploader = new Uploader({ serverBase: server.url, ingestSecret: h.SECRET, project: PROJECT, uploadEnabled: true, flushBytes: 1_500_000 });
  await uploader.handshake();
  if (blobs && !uploader.features.includes('blobs')) throw new Error(`the server does not list the blobs feature: ${JSON.stringify(uploader.features)}`);
  if (blobs) entries = await asBlobs(uploader, captureId, entries);
  await uploader.start({
    captureId,
    label,
    startedAt: entries[0].startedDateTime,
    userAgent: 'compat',
    scope: 'all-tabs',
    bodies: 'text',
    redacted: false,
    policy: POLICY,
  });
  await uploader.chunk(captureId, 1, entries.slice(0, 3), pages);
  await uploader.chunk(captureId, 2, entries.slice(3), []);
  if (!uploader.features.includes('events')) throw new Error(`the server does not list the events feature: ${JSON.stringify(uploader.features)}`);
  const reply = await uploader.post({ ...uploader.chunkPayload(captureId, 3, [], []), events: EVENTS });
  if (reply.events !== EVENTS.length) throw new Error(`the server did not count the events it stored: ${JSON.stringify(reply)}`);
  await uploader.finish(captureId, { endedAt: new Date().toISOString(), entries: entries.length, chunks: 3, events: EVENTS.length });
}

await h.scenario('compat-old-cli', async (t) => {
  const release = await h.exportRelease(await h.newDir(h.PREVIOUS_RELEASE), h.RELEASE_CLI_PATHS);
  const old = join(release, 'cli', 'netcapture.mjs');
  const withBlobs = { NETCAPTURE_FEATURES: 'policy,events,blobs' };
  const servers = [
    ['reference server', await h.startReferenceServer({ dataDir: await h.newDir('reference') }), false],
    ['application', await h.startApp({ dataDir: await h.newDir('app') }), false],
    ['reference server with blobs', await h.startReferenceServer({ dataDir: await h.newDir('reference-blobs'), env: withBlobs }), true],
    ['application with blobs', await h.startApp({ dataDir: await h.newDir('app-blobs'), env: withBlobs }), true],
  ];
  for (const [name, server, blobs] of servers) {
    t.section(name);
    const token = h.token('compat');
    const captureId = `20261015-120001-${token}`;
    const capture = sampleCapture(token);
    await upload(server, captureId, 'compat', capture, { blobs });
    const n = capture.entries.length;
    const run = (args) => h.cli(args, { url: server.url, script: old });

    const listed = h.parseList(await run(['list', '--project', PROJECT])).filter((r) => r.id === captureId);
    t.check(
      'list shows the capture, finished, with every request',
      listed.length === 1 && listed[0].requests === n && !listed[0].recording && listed[0].label === 'compat',
      JSON.stringify(listed),
    );
    const index = h.parseIndex(await run(['index', captureId]));
    t.check(
      'index lists every request in order',
      index.length === n && index.every((r, i) => r.url.startsWith(capture.entries[i].request.url.slice(0, 40))),
      index.map((r) => `${r.n} ${r.status} ${h.short(r.url)}`).join(', '),
    );
    const item = index.find((r) => r.url.includes('/api/items.json'));
    const entry = item ? JSON.parse(await run(['entry', captureId, String(item.n)])) : null;
    t.check(
      'entry gives the request with its body',
      JSON.parse(entry?.response.content.text ?? 'null')?.token === token,
      entry?.response.content.text,
    );
    const search = await run(['search', captureId, token]);
    // With blobs, the JSON response and the POST's body are blobs, which a search asks to read only with blobs=on.
    t.check(
      blobs ? 'search finds the token in URLs, inline bodies and frames' : 'search finds the token in URLs, bodies and frames',
      Number(search.match(/^(\d+) hits/m)?.[1]) >= (blobs ? 3 : 4),
      search.split('\n')[0],
    );

    const out = join(await h.runDir(), `${captureId}.${name.replace(/ /g, '-')}.har`);
    await run(['get', captureId, '--out', out]);
    const har = JSON.parse(await readFile(out, 'utf8'));
    if (blobs) {
      t.check(
        "the bodies the server keeps as blobs are inline in the download, beside the _blob 1.0.0's reader ignores",
        har.log.entries[1].response.content._blob?.digest?.startsWith('sha256:') && har.log.entries[3].response.content.encoding === 'base64',
        JSON.stringify(har.log.entries[1].response.content).slice(0, 200),
      );
    }
    const same = har.log.entries.map((e) => ({
      url: e.request.url,
      text: e.response.content.text ?? null,
      post: e.request.postData?.text ?? null,
      frames: e._webSocketMessages ?? null,
    }));
    const sent = capture.entries.map((e) => ({
      url: e.request.url,
      text: e.response.content.text ?? null,
      post: e.request.postData?.text ?? null,
      frames: e._webSocketMessages ?? null,
    }));
    t.check(
      'get downloads a valid HAR with every entry, the bodies and frames inline',
      har.log.version === '1.2' &&
        Array.isArray(har.log.pages) &&
        har.log.pages.length === 1 &&
        h.canonical(same) === h.canonical(sent) &&
        har.log._capture?.id === captureId &&
        har.log._capture?.status === 'finished',
      `${har.log.entries.length} entries, ${har.log.pages.length} pages, creator ${JSON.stringify(har.log.creator)}, status ${har.log._capture?.status}`,
    );
    t.check(
      'the HAR carries the policy the server kept from the start',
      h.canonical(har.log._capture?.policy) === h.canonical(POLICY),
      JSON.stringify(har.log._capture?.policy),
    );
    t.check(
      'and the events, after the entries, with the count from the finish',
      h.canonical(har.log._events) === h.canonical(EVENTS) && har.log._capture?.events === EVENTS.length,
      `${JSON.stringify(har.log._events)?.slice(0, 120)}; events ${har.log._capture?.events}`,
    );

    const imported = await run(['import', out, '--project', IMPORTED, '--label', `again ${name}`]);
    const importedId = imported.match(/(\S+-imported-\S+)/)?.[1];
    const back = h.parseList(await h.cli(['list', '--project', IMPORTED], { url: server.url })).find((r) => r.id === importedId);
    const backIndex = h.parseIndex(
      await h.cli(['index', importedId ?? 'none', '--project', IMPORTED], { url: server.url, allowFail: true }).then((r) => r.stdout),
    );
    t.check(
      "import uploads the HAR again as a new capture, which this checkout's CLI reads",
      back?.requests === n && backIndex.length === n,
      `${imported.trim().split('\n').at(-1)}; listed ${JSON.stringify(back)}`,
    );
    if (blobs && importedId) {
      // A body beside its _blob is no reference: the import stored it inline.
      const chunk = await (await fetch(`${server.url}/api/captures/${importedId}?project=${IMPORTED}&view=chunk&seq=1`, { headers: { 'x-netcapture-secret': h.SECRET } })).json();
      const stored = chunk.entries?.find((e) => e.request.url.includes('/api/items.json'))?.response?.content;
      t.check('and stores the bodies it read from blobs inline', JSON.parse(stored?.text ?? 'null')?.token === token, JSON.stringify(stored).slice(0, 200));
    }
  }
});
