// Value links in real Chrome (extension/links.js): which value typed or
// chosen on a page went out in which request, and where in it, as `link`
// events, and the map `netcapture fields` prints from them.
//
//   node test/e2e/scenarios/value-links.mjs
//
// With Actions on, on the fixture site's /links page: a post form saved as a
// JSON PATCH (a title, a select, a checkbox), a comment POSTed urlencoded, a
// search box whose page asks /api/lookup as it is typed into (typeahead), a
// caption and a file uploaded as multipart, a chat message sent as a JSON
// WebSocket frame, a tag added with a GraphQL mutation, and a password the
// page sends as JSON under a name that says nothing of it; then, in a tab
// of its own, a paste into the search box, the first edit there, which the
// page asks for before the agent has reported the edit. Each is linked
// from the event it was entered in to the request (or the frame) that sent
// it, by its request id and its place in it; the password is linked as
// masked, and is in no event, in no output of `fields`, and nowhere the
// server keeps it. A link never holds a value.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { joinChannel } from '../../../cli/lib/normalise.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';

await h.scenario('value-links', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('lnk');
  const TYPED = {
    titleStart: 'Spring update',
    title: `Spring update ${token}`,
    comment: `Nice post ${token}`,
    query: 'Spring',
    caption: `Cover of ${token}`,
    message: `hello ${token}`,
    tag: `gardening-${token}`,
    user: 'ada',
    password: `pw-${token}-secret`,
    pasted: `pasted ${token}`,
  };
  const filesDir = await h.newDir('files');
  const fileName = `cover-${token}.txt`;
  await writeFile(join(filesDir, fileName), `contents of ${token}`);

  const page = await h.openPage(browser, site.url(`/links?token=${token}`));
  await page.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const tabId = await ext.tabIdOf(page);
  await ext.chooseRecording({ actions: true });
  const started = await ext.startCapture({ label: 'value links', project: PROJECT });
  const { captureId } = started.state;
  await ext.waitForAttached([tabId]);
  const armedIn = async (id) =>
    (
      await ext.evaluate(async (tab) => {
        const results = await chrome.scripting.executeScript({ target: { tabId: tab }, func: () => globalThis.__netcapture?.state?.() ?? null });
        return results[0]?.result;
      }, id)
    )?.ready;
  await h.waitFor(() => armedIn(tabId), { what: 'the agent armed on /links' });
  const waitCount = (name, n = 1) => page.waitForFunction((k, m) => Number(document.body.dataset[k] || 0) >= m, { polling: 50, timeout: 10_000 }, name, n);
  const wait = (match, what) => ext.waitForEvent(match, { server: ref, project: PROJECT, what });

  // A JSON PATCH: the title typed, the status chosen by typing, the checkbox checked. The
  // title is autosaved as it is typed: once with what it held before the rest was typed.
  await page.click('#title');
  await page.keyboard.type(TYPED.titleStart);
  await site.waitFor((row) => row.path.includes('kind=links-autosave') && row.body === JSON.stringify({ title: TYPED.titleStart }));
  await page.keyboard.type(TYPED.title.slice(TYPED.titleStart.length));
  await page.focus('#status');
  await page.keyboard.type('P');
  await page.click('#featured');
  await page.click('#save');
  await waitCount('saved');
  // A urlencoded POST.
  await page.click('#comment-body');
  await page.keyboard.type(TYPED.comment);
  await page.click('#send-comment');
  await waitCount('commented');
  // A typeahead: asked for its first three characters lower-cased, which is none of what the
  // agent reported as typed, and for the whole once the typing stopped.
  await page.click('#q');
  await page.keyboard.type(TYPED.query);
  await waitCount('looked', 2);
  await page.click('h1');
  // A request of the typeahead's, after which the search box is typed into again: a field and a
  // request the second edit's commit is not linked to, since its edit began after it.
  await page.click('#q');
  await page.keyboard.press('End');
  await page.keyboard.type('s');
  await waitCount('looked', 3);
  await page.click('h1');
  // A multipart upload, with a file.
  await page.click('#caption');
  await page.keyboard.type(TYPED.caption);
  const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 10_000 }), page.click('#cover')]);
  await chooser.accept([join(filesDir, fileName)]);
  await wait((e) => e.kind === 'file', 'the file picked');
  await page.click('#upload-go');
  await waitCount('uploaded');
  // A WebSocket frame, sent on Enter.
  await page.click('#say');
  await page.keyboard.type(TYPED.message);
  await page.keyboard.press('Enter');
  await waitCount('said');
  // A GraphQL mutation.
  await page.click('#tag-name');
  await page.keyboard.type(TYPED.tag);
  await page.click('#add-tag');
  await waitCount('tagged');
  // A password, sent under a name that says nothing.
  await page.click('#user');
  await page.keyboard.type(TYPED.user);
  await page.click('#pw');
  await page.keyboard.type(TYPED.password);
  await page.click('#sign-in');
  await waitCount('signedIn');
  // A tab of its own, whose first edit is a paste into the search box: the
  // page asks for it 80 ms later, and the request is filed before the agent
  // reports the edit, which it does within 250 ms.
  const fresh = await h.openPage(browser, site.url(`/links?token=${token}-fresh`));
  await fresh.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const freshTab = await ext.tabIdOf(fresh);
  await ext.waitForAttached([freshTab]);
  await h.waitFor(() => armedIn(freshTab), { what: 'the agent armed in the fresh tab' });
  await fresh.click('#q');
  await fresh.keyboard.sendCharacter(TYPED.pasted);
  await fresh.waitForFunction(() => Number(document.body.dataset.looked || 0) >= 1, { polling: 50, timeout: 10_000 });
  await fresh.click('h1');

  await ext.waitForAllRecorded(['kind=links-autosave', 'kind=links-patch', 'kind=links-comment', '/api/lookup?q=spr', '/api/lookup?q=Springs', 'kind=links-upload', 'kind=links-tag', 'kind=links-login', '/api/lookup?q=pasted'], {
    server: ref,
    project: PROJECT,
  });
  await wait((e) => e.kind === 'link' && e.masked === 'password', 'the masked password linked');
  await wait((e) => e.kind === 'link' && String(e.at).startsWith('ws:'), 'the WebSocket frame linked');
  await wait((e) => e.kind === 'link' && e.tab === freshTab, 'the pasted value linked');
  const stored = await ext.storedText();
  await ext.stopCapture();

  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const events = har.log._events ?? [];
  const entries = har.log.entries;
  const fieldsText = await h.cli(['fields', captureId, '--project', PROJECT], { url: ref.url });
  const fieldsJson = JSON.parse(await h.cli(['fields', captureId, '--project', PROJECT, '--format', 'json'], { url: ref.url }));
  const eventsText = await h.cli(['events', captureId, '--project', PROJECT, '--kind', 'link'], { url: ref.url });
  const links = events.filter((e) => e.kind === 'link');
  const commit = (field, tab = tabId) => events.filter((e) => e.kind === 'input' && e.state === 'commit' && e.field === field && e.tab === tab).at(-1);
  const reqOf = (part) => entries.find((e) => e.request.url.includes(part))?._requestId;
  const linkTo = (entered, part) => links.filter((l) => entered && l.e === entered.id && l.req === reqOf(part));
  const said = (list) => JSON.stringify(list.map(({ at, match, masked }) => ({ at, match, masked })));

  t.section('links, each way a page sends a value');
  const title = commit('post[title]');
  const status = commit('post[status]');
  const featured = commit('post[featured]');
  t.check(
    "a JSON PATCH: the title exact at body:$.post.title, the select's choice as an option, the checkbox's state as a boolean",
    linkTo(title, 'kind=links-patch').some((l) => l.at === 'body:$.post.title' && l.match === 'exact') &&
      linkTo(status, 'kind=links-patch').some((l) => l.at === 'body:$.post.status' && l.match === 'option') &&
      linkTo(featured, 'kind=links-patch').some((l) => l.at === 'body:$.post.featured' && l.match === 'exact'),
    said([...linkTo(title, 'kind=links-patch'), ...linkTo(status, 'kind=links-patch'), ...linkTo(featured, 'kind=links-patch')]),
  );
  const autosaves = links.filter((l) => title && l.e === title.id && entries.find((e) => e._requestId === l.req)?.request.url.includes('kind=links-autosave'));
  const autosaveBody = (l) => entries.find((e) => e._requestId === l.req)?.request.postData?.text;
  t.check(
    'an autosave sent while the title was typed, before its commit, linked as typing; the one with the whole title, exactly',
    autosaves.some((l) => l.at === 'body:$.title' && l.match === 'typing' && autosaveBody(l) === JSON.stringify({ title: TYPED.titleStart })) &&
      autosaves.some((l) => l.at === 'body:$.title' && l.match === 'exact' && autosaveBody(l) === JSON.stringify({ title: TYPED.title })),
    JSON.stringify(autosaves.map((l) => [autosaveBody(l), l.match])),
  );
  const comment = commit('comment[body]');
  t.check('a urlencoded POST: form:comment[body]', linkTo(comment, 'kind=links-comment').some((l) => l.at === 'form:comment[body]' && l.match === 'exact'), said(linkTo(comment, 'kind=links-comment')));
  const queries = events.filter((e) => e.kind === 'input' && e.state === 'commit' && e.field === 'q' && e.tab === tabId);
  const [query, again] = queries;
  const lookupUrl = (l) => entries.find((e) => e._requestId === l.req)?.request.url ?? '';
  const lookups = links.filter((l) => query && l.e === query.id);
  t.check(
    'a typeahead GET: the request for its first three characters linked as a prefix of what was typed, the last as exactly it',
    query?.value === TYPED.query &&
      lookups.some((l) => l.at === 'query:q' && l.match === 'prefix' && lookupUrl(l).endsWith('q=spr')) &&
      lookups.some((l) => l.at === 'query:q' && l.match === 'exact' && lookupUrl(l).endsWith(`q=${TYPED.query}`)),
    JSON.stringify(lookups.map((l) => [lookupUrl(l), l.match])),
  );
  const againLinks = links.filter((l) => again && l.e === again.id);
  t.check(
    'typed into again, the field links its new value to the request asked since, and not to those asked before its edit began',
    again?.value === `${TYPED.query}s` &&
      againLinks.length > 0 &&
      againLinks.every((l) => lookupUrl(l).endsWith(`q=${TYPED.query}s`)) &&
      !lookups.some((l) => lookupUrl(l).endsWith(`q=${TYPED.query}s`)),
    JSON.stringify({ again: againLinks.map((l) => [lookupUrl(l), l.match]), first: lookups.map((l) => [lookupUrl(l), l.match]) }),
  );
  const caption = commit('caption');
  const file = events.find((e) => e.kind === 'file' && e.field === 'cover');
  t.check(
    "a multipart upload: the caption's text part and the file's name, both as part:<name>",
    linkTo(caption, 'kind=links-upload').some((l) => l.at === 'part:caption' && l.match === 'exact') && linkTo(file, 'kind=links-upload').some((l) => l.at === 'part:cover' && l.match === 'exact'),
    said([...linkTo(caption, 'kind=links-upload'), ...linkTo(file, 'kind=links-upload')]),
  );
  const message = commit('say');
  // The socket's handshake entry and segments, read as one: a link counts
  // a frame among all of the socket's.
  const socket = joinChannel(entries.filter((e) => e._resourceType === 'WebSocket' && e.request.url.includes(`token=${token}-links`)));
  const frameLinks = links.filter((l) => message && l.e === message.id && l.req === socket?._requestId);
  const sentAt = (l) => Number(/^ws:(\d+):/.exec(l.at)?.[1]);
  t.check(
    "a WebSocket frame: ws:<i>:$.text, by the socket's request id, where <i> is the frame's place among the socket's frames",
    frameLinks.length === 1 && /^ws:\d+:\$\.text$/.test(frameLinks[0].at) && socket?._webSocketMessages?.[sentAt(frameLinks[0])]?.type === 'send' && JSON.parse(socket._webSocketMessages[sentAt(frameLinks[0])].data).text === TYPED.message,
    JSON.stringify({ frameLinks, frames: socket?._webSocketMessages?.map((m) => m.type) }),
  );
  // The path docs/cli.md gives: fields names the socket's handshake row,
  // and entry prints that row as the whole socket, frame <i> in its place.
  const sentOn = (r) => r.fields.find((f) => message && f.id === message.id && /^ws:\d+:/.test(f.at));
  const wsRequest = fieldsJson.requests.find(sentOn);
  const wsAt = wsRequest ? sentOn(wsRequest).at : null;
  const printed = wsRequest ? JSON.parse(await h.cli(['entry', captureId, String(wsRequest.n), '--project', PROJECT], { url: ref.url })) : null;
  const printedFrame = printed?._webSocketMessages?.[Number(/^ws:(\d+):/.exec(wsAt ?? '')?.[1])];
  t.check(
    "fields names the socket's row, and entry prints it whole, with the frame the link names in its place",
    printed?._segments >= 2 && printed._requestId === socket?._requestId && printedFrame?.type === 'send' && JSON.parse(printedFrame.data).text === TYPED.message,
    JSON.stringify({ n: wsRequest?.n, at: wsAt, segments: printed?._segments, frame: printedFrame }),
  );
  const tag = commit('tag');
  t.check('a GraphQL mutation: its variables, body:$.variables.name', linkTo(tag, 'kind=links-tag').some((l) => l.at === 'body:$.variables.name' && l.match === 'exact'), said(linkTo(tag, 'kind=links-tag')));
  const password = commit('pw');
  const passwordLinks = linkTo(password, 'kind=links-login');
  t.check(
    'a masked password: its input event masked, and linked from its live value to body:$.k, with masked: password',
    password?.value?.masked === 'password' && passwordLinks.length === 1 && passwordLinks[0].at === 'body:$.k' && passwordLinks[0].match === 'exact' && passwordLinks[0].masked === 'password',
    JSON.stringify({ password, passwordLinks }),
  );
  const pasted = commit('q', freshTab);
  const pastedLinks = links.filter((l) => pasted && l.e === pasted.id);
  const pasteBegan = events.find((e) => e.kind === 'input' && e.state === 'start' && e.tab === freshTab);
  const asked = entries.find((e) => e.request.url.includes('/api/lookup?q=pasted'));
  t.check(
    "a paste that is a tab's first edit links to the request its page sent before the agent reported the edit",
    pasted?.value === TYPED.pasted && pastedLinks.length === 1 && pastedLinks[0].at === 'query:q' && pastedLinks[0].match === 'exact' && pastedLinks[0].req === asked?._requestId,
    JSON.stringify({ pastedLinks, input: pasteBegan?.t, asked: asked && [asked.startedDateTime, asked.time] }),
  );
  const user = commit('user');
  t.check(
    'each link names its tab and an event and a request of the capture, and is made once',
    links.length > 0 &&
      links.every((l) => [tabId, freshTab].includes(l.tab) && events.some((e) => e.id === l.e) && entries.some((e) => e._requestId === l.req)) &&
      new Set(links.map((l) => `${l.e} ${l.req} ${l.at}`)).size === links.length &&
      linkTo(user, 'kind=links-login').some((l) => l.at === 'body:$.u'),
    JSON.stringify(links.map(({ e, req, at, match, tab }) => ({ e, req, at, match, tab }))),
  );

  t.section('no value in a link, the password nowhere');
  const linkText = JSON.stringify(links);
  const typedIn = Object.entries(TYPED).filter(([, value]) => linkText.includes(value) && value.length > 3);
  t.check('no link holds a value typed', typedIn.length === 0, JSON.stringify(typedIn));
  const everywhere = { har: JSON.stringify(har), stored, fields: fieldsText, json: JSON.stringify(fieldsJson), events: eventsText };
  const leaked = Object.entries(everywhere).filter(([, text]) => text.includes(TYPED.password)).map(([where]) => where);
  t.check("the password is in no event, no entry, no output of fields or events, and not in the extension's storage", leaked.length === 0, JSON.stringify(leaked));
  const login = entries.find((e) => e.request.url.includes('kind=links-login'));
  t.check('the request that sent it has it masked', login?.request.postData?.text === `{"u":"${TYPED.user}","k":"[masked:password]"}`, login?.request.postData?.text);

  t.section('netcapture fields');
  const lines = fieldsText.trimEnd().split('\n');
  const rowOf = (part) => {
    const at = lines.findIndex((l) => /^r\d+ /.test(l) && l.includes(part));
    if (at === -1) return [];
    const end = lines.findIndex((l, i) => i > at && /^r[\d?]/.test(l));
    return lines.slice(at, end === -1 ? undefined : end);
  };
  const patch = rowOf('kind=links-patch');
  t.check(
    "fields lists the PATCH with what was entered, where it went, and the select's option",
    patch[0]?.includes('PATCH') &&
      patch.some((l) => /^\s+e\d+\s+textbox "Title" \[field=post\[title\]\]\s+body:\$\.post\.title$/.test(l)) &&
      patch.some((l) => /combobox "Status" \[field=post\[status\]\]\s+body:\$\.post\.status\s+\(option "Published" = "published"\)$/.test(l)) &&
      patch.some((l) => /checkbox "Featured" \[field=post\[featured\]\]\s+body:\$\.post\.featured$/.test(l)),
    patch.join('\n'),
  );
  const upload = rowOf('kind=links-upload');
  t.check('fields names the file by its name, and the caption', upload.some((l) => l.includes('part:cover') && l.includes(`("${fileName}")`)) && upload.some((l) => /textbox "Caption" \[field=caption\]\s+part:caption$/.test(l)), upload.join('\n'));
  const signIn = rowOf('kind=links-login');
  t.check('fields says the password was masked, and nothing of it', signIn.some((l) => /textbox "Password" \[field=pw\]\s+body:\$\.k\s+<masked password>$/.test(l)), signIn.join('\n'));
  const ws = rowOf(`token=${token}-links`);
  t.check('fields lists the WebSocket with the frame the message went in', ws[0]?.includes('GET') && ws.some((l) => /textbox "Message" \[field=say\]\s+ws:\d+:\$\.text$/.test(l)), ws.join('\n'));
  const typeahead = lines.filter((l) => /searchbox "Search posts" \[field=q\]\s+query:q/.test(l));
  t.check('fields marks the typeahead request asked while typing', typeahead.some((l) => l.endsWith('(prefix while typing)')) && typeahead.some((l) => l.endsWith('query:q')), typeahead.join('\n'));
  const autosaved = rowOf('kind=links-autosave');
  t.check('and the autosave sent while typing', lines.some((l) => /textbox "Title" \[field=post\[title\]\]\s+body:\$\.title\s+\(while typing\)$/.test(l)), autosaved.join('\n'));
  const counted = Number(/^(\d+) requests carry values entered on the page$/.exec(lines[0])?.[1]);
  t.check('its count is the number of requests listed, and the JSON form lists the same', counted === lines.filter((l) => /^r[\d?]/.test(l)).length && counted === fieldsJson.requests.length, `${lines[0]} / ${fieldsJson.requests.length}`);
  t.check('events prints each link with the e<n> it links', eventsText.trimEnd().split('\n').slice(1).every((l) => /\blink\s+e\d+\s+\S+\s+req \S+/.test(l)) && eventsText.includes('<masked password>'), eventsText);
});
