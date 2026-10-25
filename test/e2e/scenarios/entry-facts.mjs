// Entry facts: the fields that say what a request was and what made it,
// recorded by Chrome from pages built to produce each one, and read back from
// the server with the CLI.
//
//   node test/e2e/scenarios/entry-facts.mjs
//
// One tab, attached on /blank, then sent to /entry-facts on blog.example.test,
// so nothing the page does races the attach. The page makes:
//
//   - GraphQL calls (a name, a name only in the query, a batch of five, a
//     persisted query over GET) and JSON-RPC calls (one, a batch):
//     _operation;
//   - a form POST for PATCH and a multipart one with a binary file for PUT,
//     both into a frame of the page, and a fetch with X-HTTP-Method-Override:
//     _methodOverride; a binary fetch body, and the file uploaded by fetch as
//     multipart form data: postData._encoding. Chrome reports the form's
//     body without the file's contents, a limitation docs/extension.md
//     documents;
//   - a redirected fetch, whose hops share _requestId; the document and its
//     requests share _loaderId;
//   - a fetch from a dedicated worker and one from an out-of-process frame
//     (on the site's address, another site): _target. They fetch only once the
//     page is done, so the recorder has had their sessions attached: a
//     request made before the network is enabled on a new session is not
//     reported at all. The frame's document and the worker's script are
//     filed at Stop as still in flight, a limitation docs/extension.md
//     documents: Chrome ends them on another session than they started on;
//
// Then the link to /facts-next, which the page's speculation rules ask Chrome
// to prerender: _prerender. Chrome 155 does not prerender in a tab an
// extension is debugging, a limitation docs/extension.md documents; the page
// is then checked as an ordinary navigation. Should a Chrome prerender it,
// what it loaded before it was shown must be marked and filed under the page
// that was shown.
//
// Last, in a capture of its own, the service worker is restarted while
// /entry-facts is open: Chrome keeps the frame's and the worker's sessions
// and does not report them attached again, so the new worker has to learn
// what they are before their next fetches can name them.
//
// Every server keeps the fields that begin with _, so the HAR the CLI
// downloads from the reference server must be valid HAR 1.2 carrying them.
// Its index rows hold the summary fields, one per entry, and, since both
// servers offer the events feature, the fields that join an entry to the
// events: page, frame, req, initiator, op and target, each the entry's own and
// present exactly when the entry has it, so that events recorded in Chrome
// can be matched to its requests. Release 1.0.0's CLI prints the same index
// and downloads the same HAR. When the application is built, the HAR is
// imported into it too, and its copy must carry the same facts, and its
// index the same join fields.

import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BINARY_BODY, BINARY_FILE } from '../../site/server.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const LABEL = 'entry-facts';
/** The fields of an index row (docs/protocol.md, Index rows). No entry fact is one of them. */
const INDEX_FIELDS = new Set(['n', 'at', 'ms', 'method', 'url', 'status', 'type', 'mime', 'size', 'hasBody', 'posted', 'tab', 'error']);
/**
 * The fields an index row gains on a server with the events feature, each
 * from the entry's field it joins on, and present exactly when the entry has
 * that field (docs/protocol.md, Index rows).
 */
const JOIN_FIELDS = {
  page: (e) => e.pageref,
  frame: (e) => e._frameId,
  req: (e) => e._requestId,
  initiator: (e) => e._initiator?.type,
  op: (e) => e._operation,
  target: (e) => e._target?.type,
};

/**
 * What is wrong with `rows` as the index of `entries` on a server with the
 * events feature: a row for no entry, a field that is neither a summary nor a
 * join field, or a join field that is not the entry's, or missing.
 */
function joinProblems(rows, entries) {
  const problems = [];
  if (rows.length !== entries.length) problems.push(`${rows.length} rows for ${entries.length} entries`);
  for (const [n, row] of rows.entries()) {
    const extra = Object.keys(row).filter((k) => !INDEX_FIELDS.has(k) && !(k in JOIN_FIELDS));
    if (extra.length) problems.push(`row ${n} has ${extra.join(', ')}`);
    for (const [field, of] of Object.entries(JOIN_FIELDS)) {
      const want = entries[n] && of(entries[n]);
      if (row[field] !== want) problems.push(`row ${n} ${field} ${JSON.stringify(row[field])}, entry ${JSON.stringify(want)}`);
    }
  }
  return problems;
}
/** Every fact this scenario looks at, as `entry` maps them; postData._encoding as `_encoding`. */
const FACTS = ['_requestId', '_loaderId', '_target', '_prerender', '_operation', '_methodOverride', '_encoding'];

// --- HAR 1.2 ----------------------------------------------------------------

const HAR_KEYS = {
  entry: ['pageref', 'startedDateTime', 'time', 'request', 'response', 'cache', 'timings', 'serverIPAddress', 'connection', 'comment'],
  request: ['method', 'url', 'httpVersion', 'cookies', 'headers', 'queryString', 'postData', 'headersSize', 'bodySize', 'comment'],
  postData: ['mimeType', 'params', 'text', 'comment'],
  response: ['status', 'statusText', 'httpVersion', 'cookies', 'headers', 'content', 'redirectURL', 'headersSize', 'bodySize', 'comment'],
  content: ['size', 'compression', 'mimeType', 'text', 'encoding', 'comment'],
};

/** What keeps `har` from being valid HAR 1.2, as a list of messages: required fields and their types, and custom fields not starting with _. */
function harProblems(har) {
  const problems = [];
  const need = (where, value, type) => {
    const ok = type === 'array' ? Array.isArray(value) : type === 'object' ? value != null && typeof value === 'object' && !Array.isArray(value) : typeof value === type;
    if (!ok) problems.push(`${where} is ${JSON.stringify(value)?.slice(0, 60)}, not ${type}`);
  };
  const custom = (where, object, kind) => {
    for (const key of Object.keys(object ?? {})) if (!HAR_KEYS[kind].includes(key) && !key.startsWith('_')) problems.push(`${where}.${key} is not HAR and does not begin with _`);
  };
  if (har?.log?.version !== '1.2') problems.push(`log.version is ${har?.log?.version}`);
  need('log.creator.name', har?.log?.creator?.name, 'string');
  need('log.creator.version', har?.log?.creator?.version, 'string');
  need('log.pages', har?.log?.pages, 'array');
  need('log.entries', har?.log?.entries, 'array');
  for (const [i, e] of (har?.log?.entries ?? []).entries()) {
    const at = `entries[${i}]`;
    custom(at, e, 'entry');
    if (Number.isNaN(Date.parse(e.startedDateTime))) problems.push(`${at}.startedDateTime is ${e.startedDateTime}`);
    if (!(typeof e.time === 'number' && e.time >= 0)) problems.push(`${at}.time is ${e.time}`);
    need(`${at}.request`, e.request, 'object');
    need(`${at}.response`, e.response, 'object');
    need(`${at}.cache`, e.cache, 'object');
    need(`${at}.timings`, e.timings, 'object');
    const { request: rq = {}, response: rs = {}, timings = {} } = e;
    custom(`${at}.request`, rq, 'request');
    for (const [k, type] of [['method', 'string'], ['url', 'string'], ['httpVersion', 'string'], ['cookies', 'array'], ['headers', 'array'], ['queryString', 'array'], ['headersSize', 'number'], ['bodySize', 'number']]) need(`${at}.request.${k}`, rq[k], type);
    if (rq.postData !== undefined) {
      custom(`${at}.request.postData`, rq.postData, 'postData');
      need(`${at}.request.postData.mimeType`, rq.postData.mimeType, 'string');
      if (typeof rq.postData.text !== 'string' && !Array.isArray(rq.postData.params)) problems.push(`${at}.request.postData has neither text nor params`);
    }
    custom(`${at}.response`, rs, 'response');
    for (const [k, type] of [['status', 'number'], ['statusText', 'string'], ['httpVersion', 'string'], ['cookies', 'array'], ['headers', 'array'], ['content', 'object'], ['redirectURL', 'string'], ['headersSize', 'number'], ['bodySize', 'number']]) need(`${at}.response.${k}`, rs[k], type);
    custom(`${at}.response.content`, rs.content, 'content');
    need(`${at}.response.content.size`, rs.content?.size, 'number');
    need(`${at}.response.content.mimeType`, rs.content?.mimeType, 'string');
    for (const k of ['send', 'wait', 'receive']) if (!(typeof timings[k] === 'number' && timings[k] >= 0)) problems.push(`${at}.timings.${k} is ${timings[k]}`);
  }
  return problems;
}

/** The facts an entry carries, by name (FACTS). */
const factsOf = (e) =>
  Object.fromEntries(FACTS.map((k) => [k, k === '_encoding' ? e.request?.postData?._encoding : e[k]]).filter(([, v]) => v !== undefined));

await h.scenario('entry-facts', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  const chromeVersion = await browser.version();
  t.log(`${chromeVersion}, reference server ${ref.url}, fixture site ${site.origin('blog')}`);

  const manifest = await ext.evaluate(() => chrome.runtime.getManifest());
  t.check(
    'the installed extension declares that it needs Chrome 125',
    manifest.minimum_chrome_version === '125',
    `minimum_chrome_version ${JSON.stringify(manifest.minimum_chrome_version)}, running ${chromeVersion}`,
  );

  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);
  const { state } = await ext.startCapture({ label: LABEL, project: PROJECT });
  const captureId = state.captureId;
  await ext.waitForAttached([tabId]);

  const token = h.token('facts');
  const factsUrl = site.url(`/entry-facts?token=${token}`);
  const frameUrl = `http://127.0.0.1:${site.hosts.blog.port}/facts-frame?token=${token}`;
  const workerUrl = site.url(`/facts-worker.js?token=${token}`);
  const nextUrl = site.url(`/facts-next?token=${token}`);
  await page.goto(factsUrl);
  await h.pageDone(page);
  const fromWorker = await page.evaluate(() => window.fromWorker());
  const fromFrame = await page.evaluate(() => window.fromFrame());
  t.check('the worker and the frame each fetched', fromWorker === 'fetched' && fromFrame === 'frame', `${fromWorker}, ${fromFrame}`);

  // Unrecorded, Chrome starts the prerender as soon as it reads the rules,
  // well before the page is done: its document request carries
  // Sec-Purpose: prefetch;prerender. The wait gives a recorded tab the same
  // chance, and more.
  const prerender = await site
    .waitFor((r) => r.path === `/facts-next?token=${token}` && /prerender/.test(r.headers['sec-purpose'] ?? ''), {
      timeout: 3000,
      what: 'a prerender of /facts-next',
    })
    .catch(() => null);
  t.limitation(
    'Chrome does not prerender in a tab that is being recorded',
    !prerender,
    prerender ? `${chromeVersion} prerendered /facts-next (Sec-Purpose: ${prerender.headers['sec-purpose']})` : `${chromeVersion}: no prerender of /facts-next within 3 s`,
  );
  await page.click('#next');
  await page.waitForFunction((u) => location.href === u && document.title === 'done', { polling: 50, timeout: 15_000 }, nextUrl);
  await ext.waitForAllRecorded([`token=${token}-worker`, `token=${token}-frame`, `token=${token}-next-shown`, '/form-sink', '/rpc?', '/graphql?']);

  const stopped = await ext.stopCapture();
  t.check(
    'Stop uploads every entry',
    stopped.state.lastError === null && stopped.state.pending === 0 && stopped.state.uploaded === stopped.state.entries,
    `entries ${stopped.state.entries}, uploaded ${stopped.state.uploaded}, pending ${stopped.state.pending}, lastError ${stopped.state.lastError}`,
  );

  // --- the server's copy ------------------------------------------------------
  const har = await h.cliGetHar(captureId, { url: ref.url });
  const entries = har.log.entries;
  const all = (part) => entries.filter((e) => e.request.url.includes(part));
  const one = (part) => {
    const found = all(part);
    if (found.length !== 1) throw new Error(`${found.length} entries match ${part}: ${found.map((e) => e.request.url).join(', ')}`);
    return found[0];
  };
  const show = (e) => `${h.short(e.request.url)} ${JSON.stringify(factsOf(e))}`;
  t.log(`${entries.length} entries:\n${entries.map((e) => `    ${show(e)}`).join('\n')}`);
  const problems = harProblems(har);
  t.check('the downloaded HAR is valid HAR 1.2, every added field beginning with _', problems.length === 0, problems.slice(0, 10).join('; ') || `${entries.length} entries`);

  const doc = one(`/entry-facts?token=${token}`);
  const frameDoc = one(`/facts-frame?token=${token}`);
  const workerFetch = one(`token=${token}-worker`);
  const frameFetch = one(`token=${token}-frame`);
  const graphql = all('/graphql?');
  const rpc = all('/rpc?');
  const patch = one(`/form-sink?token=${token}-patch`);
  const put = one(`/form-sink?token=${token}-put`);
  const upload = one(`/api/echo?token=${token}-upload`);
  const override = one(`/api/echo?token=${token}-override`);
  const binary = one(`/api/echo?token=${token}-binary`);
  const hop = one('/redirect?');
  const landed = one(`token=${token}-redirected`);
  const nextDoc = one(`/facts-next?token=${token}`);
  const workerScript = one(`/facts-worker.js?token=${token}`);

  // --- _requestId and _loaderId -----------------------------------------------
  t.check(
    'every entry carries its request id',
    entries.every((e) => typeof e._requestId === 'string' && e._requestId !== ''),
    entries.filter((e) => !e._requestId).map(show).join('; ') || 'all',
  );
  const sharing = Object.values(Object.groupBy(entries, (e) => e._requestId)).filter((group) => group.length > 1);
  t.check(
    "the hops of a redirect share it, and no other entries do; _redirect marks the hop",
    hop._requestId === landed._requestId && hop._redirect === true && landed._redirect === undefined && sharing.length === 1,
    `hop ${hop._requestId} ${hop.response.status}, landed ${landed._requestId}; shared: ${sharing.map((g) => g.map(show).join(' + ')).join('; ')}`,
  );
  const pageRequests = [...graphql, ...rpc, override, binary, upload, hop, landed];
  t.check(
    "a document's loader id is its request id, and the page's requests carry it",
    doc._loaderId === doc._requestId && pageRequests.every((e) => e._loaderId === doc._loaderId),
    `document ${doc._requestId}/${doc._loaderId}; ${pageRequests.filter((e) => e._loaderId !== doc._loaderId).map(show).join('; ') || 'all match'}`,
  );
  t.check(
    "an out-of-process frame's document and its fetch share the frame's loader id",
    frameDoc._loaderId === frameDoc._requestId && frameFetch._loaderId === frameDoc._loaderId && frameDoc._loaderId !== doc._loaderId,
    `frame document ${frameDoc._requestId}/${frameDoc._loaderId}, fetch ${frameFetch._loaderId}`,
  );
  t.check("a worker's fetch belongs to no document load: no _loaderId", workerFetch._loaderId === undefined, show(workerFetch));
  t.check(
    'the next page is a document load of its own',
    nextDoc._loaderId === nextDoc._requestId && nextDoc._loaderId !== doc._loaderId,
    show(nextDoc),
  );

  // --- _target ------------------------------------------------------------------
  t.check('the worker\'s fetch names the worker', h.canonical(workerFetch._target) === h.canonical({ type: 'worker', url: workerUrl }), show(workerFetch));
  t.check('the frame\'s fetch names the frame', h.canonical(frameFetch._target) === h.canonical({ type: 'iframe', url: frameUrl }), show(frameFetch));
  const targeted = entries.filter((e) => e._target);
  t.check(
    "nothing else has a _target: the page's requests, the frame's document and the in-process frame's forms",
    targeted.length === 2 && patch._target === undefined && frameDoc._target === undefined,
    targeted.map(show).join('; '),
  );

  // --- _operation ---------------------------------------------------------------
  const operations = (list) => list.map((e) => e._operation).sort();
  t.check(
    'GraphQL calls are named: operationName, the name in the query, a batch, a persisted query over GET',
    h.canonical(operations(graphql)) === h.canonical(['graphql:#3f9a1c2e', 'graphql:PostsPage', 'graphql:SearchPosts', 'graphql:Viewer,Posts,Tags(+2)']),
    graphql.map(show).join('; '),
  );
  t.check('JSON-RPC calls are named by their method, a batch by its methods', h.canonical(operations(rpc)) === h.canonical(['jsonrpc:cart.get,user.get', 'jsonrpc:cart.update']), rpc.map(show).join('; '));
  const named = entries.filter((e) => e._operation);
  t.check('no other request has an _operation', named.length === graphql.length + rpc.length, named.map(show).join('; '));

  // --- _methodOverride ----------------------------------------------------------
  t.check(
    "a form's _method is the method its POST stands for, urlencoded and multipart",
    patch.request.method === 'POST' && patch._methodOverride === 'PATCH' && put.request.method === 'POST' && put._methodOverride === 'PUT',
    `${show(patch)}; ${show(put)}`,
  );
  t.check('so is an X-HTTP-Method-Override header', override.request.method === 'POST' && override._methodOverride === 'DELETE', show(override));
  const overridden = entries.filter((e) => e._methodOverride);
  t.check('no other request has a _methodOverride', overridden.length === 3, overridden.map(show).join('; '));

  // --- postData._encoding -------------------------------------------------------
  const bytes = (post) => (post?._encoding === 'base64' ? Buffer.from(post.text, 'base64') : Buffer.from(post?.text ?? ''));
  t.check(
    'a binary fetch body is stored as base64, marked, with its size in bytes',
    binary.request.postData?._encoding === 'base64' &&
      bytes(binary.request.postData).equals(Buffer.from(BINARY_BODY)) &&
      binary.request.bodySize === BINARY_BODY.length,
    `${JSON.stringify(binary.request.postData)}, bodySize ${binary.request.bodySize}`,
  );
  const uploadBody = bytes(upload.request.postData);
  t.check(
    'multipart form data with a binary file is stored as base64, file and fields intact',
    upload.request.postData?._encoding === 'base64' &&
      uploadBody.includes(Buffer.from(BINARY_FILE)) &&
      uploadBody.includes(Buffer.from(`name="caption"\r\n\r\n${token}\r\n`)) &&
      upload.request.bodySize === uploadBody.length,
    `${upload.request.postData?.mimeType}, ${upload.request.postData?._encoding}, ${uploadBody.length} bytes, bodySize ${upload.request.bodySize}`,
  );
  const putBody = bytes(put.request.postData);
  const putLength = Number(put.request.headers.find((x) => x.name.toLowerCase() === 'content-length')?.value);
  t.limitation(
    "Chrome reports a form submission's body without the contents of the files it uploads",
    !putBody.includes(Buffer.from(BINARY_FILE)),
    `${putBody.length} of ${putLength} bytes recorded, ${put.request.postData?._encoding ?? 'text'}; the ${BINARY_FILE.length}-byte file ${putBody.includes(Buffer.from(BINARY_FILE)) ? 'is' : 'is not'} in it`,
  );
  const searchPosts = graphql.find((e) => e._operation === 'graphql:SearchPosts');
  t.check(
    'text bodies stay text: a urlencoded form, a JSON body',
    patch.request.postData?._encoding === undefined &&
      patch.request.postData?.text === '_method=PATCH&title=Hello' &&
      searchPosts?.request.postData?._encoding === undefined &&
      JSON.parse(searchPosts?.request.postData?.text ?? 'null')?.variables?.q === token,
    `${JSON.stringify(patch.request.postData)}; ${searchPosts?.request.postData?.text}`,
  );
  const encoded = entries.filter((e) => e.request.postData?._encoding);
  t.check('no other body is marked', encoded.length === 2, encoded.map(show).join('; '));

  // --- _prerender ---------------------------------------------------------------
  const nextFetches = all(`token=${token}-next-`);
  const firstPage = doc.pageref;
  if (!prerender) {
    t.check(
      'not prerendered: /facts-next loads as an ordinary navigation, with a page of its own, and nothing is marked _prerender',
      entries.every((e) => e._prerender === undefined) &&
        nextDoc.pageref && nextDoc.pageref !== firstPage &&
        // Titled with its document's title, as the tab showed it at DOMContentLoaded.
        har.log.pages.some((p) => p.id === nextDoc.pageref && ['loading', 'done'].includes(p.title)) &&
        h.canonical(nextFetches.map((e) => e.request.url.split('-next-')[1]).sort()) === h.canonical(['loaded', 'shown']),
      `${show(nextDoc)} on ${nextDoc.pageref} (first page ${firstPage}); ${nextFetches.map(show).join('; ')}`,
    );
  } else {
    const before = nextFetches.find((e) => e.request.url.endsWith('-next-prerendering'));
    const shown = nextFetches.find((e) => e.request.url.endsWith('-next-shown'));
    t.check(
      'prerendered: what /facts-next loaded before it was shown is marked _prerender and filed under the page shown',
      nextDoc._prerender === true && before?._prerender === true && nextDoc.pageref === firstPage && before?.pageref === firstPage,
      `${show(nextDoc)} on ${nextDoc.pageref}; ${before && show(before)} on ${before?.pageref}; first page ${firstPage}`,
    );
    t.check('and what it loaded once shown is not', shown && shown._prerender === undefined, shown && show(shown));
  }

  // --- the index ------------------------------------------------------------------
  const rows = await h.serverIndex({ url: ref.url, captureId, project: PROJECT });
  const rowProblems = joinProblems(rows, entries);
  t.check(
    "index rows hold the summary fields and the join fields, one per entry, each join field the entry's, present exactly when the entry has it",
    rowProblems.length === 0,
    rowProblems.slice(0, 8).join('; ') || `${rows.length} rows`,
  );
  // Chrome's entries give every join field somewhere on this page: the
  // frame and request of each document, the initiator of each subresource,
  // the GraphQL and JSON-RPC operations, and the frame's and worker's target.
  const seen = Object.fromEntries(Object.keys(JOIN_FIELDS).map((field) => [field, [...new Set(rows.map((r) => r[field]).filter((v) => v !== undefined))]]));
  t.check(
    'the recorded entries give every join field, on the rows of the entries that have it',
    Object.values(seen).every((values) => values.length > 0) && seen.target.includes('iframe') && seen.target.includes('worker'),
    Object.entries(seen).map(([field, values]) => `${field}: ${values.length} (${values.slice(0, 4).join(', ')})`).join('; '),
  );
  const indexOut = await h.cli(['index', captureId], { url: ref.url });
  const printed = h.parseIndex(indexOut);
  const mismatched = printed.filter((r) => {
    const e = entries[r.n];
    return !e || r.method !== e.request.method || r.status !== String(e.response.status) || !e.request.url.startsWith(r.url.replace(/…$/, '')) || r.hasBody !== Boolean(e.response.content.text);
  });
  t.check(
    'cli index lists every entry as the HAR has it',
    printed.length === entries.length && mismatched.length === 0,
    `${printed.length} rows for ${entries.length} entries; mismatched: ${mismatched.map((r) => `${r.n} ${r.method} ${r.url}`).join('; ') || 'none'}`,
  );
  const release = await h.exportRelease(await h.newDir(h.PREVIOUS_RELEASE), h.RELEASE_CLI_PATHS);
  const oldCli = join(release, 'cli', 'netcapture.mjs');
  const oldIndex = await h.cli(['index', captureId], { url: ref.url, script: oldCli });
  // This CLI prints the capture's policy first, which release 1.0.0's does not know.
  const [policyLine, ...requestLines] = indexOut.split('\n');
  const sameRows = oldIndex === requestLines.join('\n');
  t.check(
    `release ${h.PREVIOUS_RELEASE}'s cli index prints the same, but for the policy line`,
    policyLine.startsWith('policy: ') && sameRows,
    sameRows ? `${printed.length} rows; ${policyLine}` : `\n${oldIndex}\n---\n${indexOut}`,
  );
  const oldHar = await h.cliGetHar(captureId, { url: ref.url, script: oldCli, project: PROJECT });
  t.check(
    `release ${h.PREVIOUS_RELEASE}'s cli get downloads the same entries, facts and all`,
    JSON.stringify(oldHar.log.entries) === JSON.stringify(entries),
    `${oldHar.log.entries.length} entries`,
  );

  // --- the application ------------------------------------------------------------
  if (existsSync(join(h.REPO, '.next', 'BUILD_ID'))) {
    const app = await h.startApp({ dataDir: await h.newDir('app') });
    const file = join(t.dir, 'entry-facts.har');
    await writeFile(file, JSON.stringify(har));
    const imported = await h.cli(['import', file, '--project', PROJECT, '--label', 'entry facts'], { url: app.url });
    const importedId = imported.match(/(\S+-imported-\S+)/)?.[1];
    const appHar = await h.cliGetHar(importedId, { url: app.url, project: PROJECT });
    const lost = entries.filter((e, i) => h.canonical(factsOf(e)) !== h.canonical(factsOf(appHar.log.entries[i] ?? {})));
    t.check(
      "the application keeps every fact of an imported capture, and its HAR is valid",
      appHar.log.entries.length === entries.length && lost.length === 0 && harProblems(appHar).length === 0,
      `${appHar.log.entries.length} entries; changed: ${lost.map(show).join('; ') || 'none'}; ${harProblems(appHar).slice(0, 5).join('; ') || 'valid'}`,
    );
    const appRows = await h.serverIndex({ url: app.url, captureId: importedId, project: PROJECT });
    const appProblems = joinProblems(appRows, entries);
    t.check(
      'and its index rows the same summary and join fields',
      appProblems.length === 0,
      appProblems.slice(0, 8).join('; ') || `${appRows.length} rows`,
    );
    await app.stop();
  } else {
    t.note('the application is not built, so only the reference server is read; `npm run build` adds it');
  }

  // --- requests filed at Stop as still in flight --------------------------------
  // Chrome reports the frame's document and the worker's script starting on
  // the page's session and ending on the frame's or the worker's, and the
  // recorder does not join the two. Nothing else may be left unfinished.
  const unfinished = entries.filter((e) => e._error === 'still in flight when the recording stopped');
  const split = [frameDoc, workerScript];
  t.limitation(
    "an out-of-process frame's document and a dedicated worker's script are filed at Stop as still in flight",
    split.every((e) => unfinished.includes(e)),
    split.map((e) => `${h.short(e.request.url)} status ${e.response.status}, ${e._error ?? 'finished'}`).join('; '),
  );
  t.check('nothing else is filed at Stop as still in flight', unfinished.every((e) => split.includes(e)), unfinished.filter((e) => !split.includes(e)).map(show).join('; ') || 'none');

  // --- a worker restart -----------------------------------------------------------
  // A capture of its own, so that nothing the restart loses touches the
  // checks above. The service worker is stopped, as Chrome's idle eviction
  // does, while the page's frame and worker live on.
  t.section('worker restart');
  const again = h.token('facts-restart');
  const againWorker = site.url(`/facts-worker.js?token=${again}`);
  const againFrame = `http://127.0.0.1:${site.hosts.blog.port}/facts-frame?token=${again}`;
  const second = await ext.startCapture({ label: `${LABEL} restart`, project: PROJECT });
  await ext.waitForAttached([tabId]);
  await page.goto(site.url(`/entry-facts?token=${again}`));
  await h.pageDone(page);
  await page.evaluate(() => window.fromWorker());
  await page.evaluate(() => window.fromFrame());
  await ext.waitForAllRecorded([`token=${again}-worker`, `token=${again}-frame`]);
  // The counters are persisted 400 ms after a change, which a worker evicted
  // after 30 idle seconds never beats, and the popup's status poll would wake
  // the worker itself.
  await ext.waitForPersisted();
  await ext.closePopup();
  // A resume sets the flush alarm again once its tabs are attached, so a new
  // alarm time says start({ resume }) got that far.
  const alarmBefore = (await ext.flushAlarm())?.scheduledTime;
  const restart = await ext.restartWorker();
  await h.waitFor(async () => (await ext.flushAlarm())?.scheduledTime !== alarmBefore, { timeout: 15_000, what: 'the capture resumed (flush alarm set again)' });
  const resumed = await ext.waitForState((s) => s.recording && s.captureId === second.state.captureId, { what: 'the resumed capture' });
  t.check('the worker restarted, and the capture resumed', restart.to > restart.from && resumed.recording, `worker ${restart.from} -> ${restart.to} in ${restart.ms} ms, woken by ${restart.wokenBy}`);
  const fetchedAgain = [await page.evaluate(() => window.fromWorker('-restarted')), await page.evaluate(() => window.fromFrame('-restarted'))];
  t.check('the worker and the frame fetched again after it', h.canonical(fetchedAgain) === h.canonical(['fetched', 'frame']), fetchedAgain.join(', '));
  await ext.waitForAllRecorded([`token=${again}-restarted-worker`, `token=${again}-restarted-frame`]);
  await ext.stopCapture();
  const restarted = (await h.cliGetHar(second.state.captureId, { url: ref.url })).log.entries;
  const fetchOf = (part) => restarted.find((e) => e.request.url.includes(`token=${again}${part}`));
  const namesIt = (e, type, url) => h.canonical(e?._target) === h.canonical({ type, url });
  t.check(
    'before the restart, the worker\'s and the frame\'s fetches name them',
    namesIt(fetchOf('-worker'), 'worker', againWorker) && namesIt(fetchOf('-frame'), 'iframe', againFrame),
    [fetchOf('-worker'), fetchOf('-frame')].map((e) => e && show(e)).join('; '),
  );
  t.check(
    'after it, their fetches still name them',
    namesIt(fetchOf('-restarted-worker'), 'worker', againWorker) && namesIt(fetchOf('-restarted-frame'), 'iframe', againFrame),
    [fetchOf('-restarted-worker'), fetchOf('-restarted-frame')].map((e) => e && show(e)).join('; '),
  );

  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
