// The Light preset in real Chrome, read back with `netcapture timeline`:
// what a person did and the requests that followed, in time, each request
// under the action it started after (cli/timeline.mjs).
//
//   node test/e2e/scenarios/light-timeline.mjs
//
// Light is chosen in the popup's Record choice. On the fixture site's
// /timeline pages, a person opens a post from the list (a link, a document
// loaded with its stylesheet, script and image, and a fetch of its
// revisions), types a new title, which the page autosaves, searches (a
// GraphQL operation the page does not poll), clicks a button whose name a
// page wrote to reverse and colour a terminal's line, and saves (a form
// POSTed and redirected to the post). The post opens a WebSocket as it
// loads; there the person opens its comments, a route the page changes to
// with pushState before it asks for them, opens another socket, scrolls to
// the end, which asks for more posts, and marks a moment. All the
// while the edit page polls for notifications and for an unread count over
// the same GraphQL endpoint, and another tab, open since before Start, asks
// for its items by timer. The timeline lists each of these where it
// belongs, the document of each navigation as exact, the values the
// autosave and the form carried, the comments under their click and not
// the route, which loads no page, the sockets listed though Chrome names no
// frame or initiator for one, the polls folded once they are polls, no
// request under another tab's action, every request once, the frames of
// the socket with --frames on, and what the page wrote quoted and escaped.

import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
/** The line a block of the timeline begins with: a time of day, then a reference. */
const TOP = /^\d\d:\d\d:\d\d\.\d{3} {2}\S/;

await h.scenario('light-timeline', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('tl');
  const TITLE = `Spring update ${token}`;
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const counted = (p, name, n = 1) => p.waitForFunction((k, m) => Number(document.body.dataset[k] || 0) >= m, { polling: 50, timeout: 15_000 }, name, n);
  // A person's pause between seeing the page answer and acting again. A
  // person does not act within the 20 ms the timeline allows between the
  // page's clock and the network's, which would list a request the page
  // sent just before under the next action; puppeteer can, once the page's
  // count has moved.
  const beat = () => h.sleep(200);
  const armedIn = async (tab, path) =>
    (
      await ext.evaluate(
        async (id, want) => {
          const [result] = await chrome.scripting.executeScript({ target: { tabId: id }, func: () => ({ state: globalThis.__netcapture?.state?.() ?? null, path: location.pathname }) });
          return result?.result?.path === want ? result.result.state : null;
        },
        tab,
        path,
      )
    )?.ready;

  // Another tab first, so that the page under test is the one Start records
  // the site of, and opened last.
  const other = await h.openPage(browser, site.url(`/timeline/other?token=${token}`));
  await ready(other);
  const otherTab = await ext.tabIdOf(other);
  const page = await h.openPage(browser, site.url(`/timeline?token=${token}`));
  await ready(page);
  const tabId = await ext.tabIdOf(page);

  // --- Light, chosen in the popup ----------------------------------------------
  t.section('Light');
  const record = await ext.chooseRecording({ preset: 'light' });
  const idle = await ext.waitForPopup((p) => p.record?.preset === 'light' && p.pages !== null, { what: 'Light shown, with the Pages line' });
  t.check(
    'the Record choice offers Light, which switches Actions on over Network only, and shows the Pages line',
    record.preset === 'light' &&
      record.actions === true &&
      record.bodies === 'text' &&
      record.maxBodyBytes === 2_000_000 &&
      JSON.stringify(idle.record.presets) === JSON.stringify(['network', 'light', 'standard', 'full', 'custom']) &&
      idle.record.actions === true &&
      idle.record.summary === 'Requests and responses, text bodies up to 2 MB, actions' &&
      idle.pages?.text === 'blog.example.test',
    JSON.stringify({ record, popup: idle.record, pages: idle.pages }),
  );
  const started = await ext.startCapture({ label: 'light timeline', project: PROJECT });
  const { captureId, policy } = started.state;
  await ext.waitForAttached([tabId, otherTab]);
  t.check(
    'the capture pins Light: actions on the site the popup proposed, and nothing turned off',
    policy?.preset === 'light' && policy.actions === true && h.canonical(policy.pages) === h.canonical(['blog.example.test']) && !policy.off && policy.server?.events === true,
    JSON.stringify(policy),
  );
  await h.waitFor(() => armedIn(tabId, '/timeline'), { what: 'the agent armed on /timeline' });

  // --- the walk -----------------------------------------------------------------
  t.section('walk');
  const wait = (match, what) => ext.waitForEvent(match, { server: ref, project: PROJECT, what });
  await Promise.all([page.waitForNavigation(), page.click('#edit')]);
  await ready(page);
  await counted(page, 'revisions');
  await h.waitFor(() => armedIn(tabId, '/timeline/edit'), { what: 'the agent armed on /timeline/edit' });
  // Four rounds of polls, which makes the fourth of each a poll, before anything is typed.
  await counted(page, 'polled', 4);
  await counted(page, 'unread', 4);
  await page.click('#title');
  await page.keyboard.type(TITLE);
  await counted(page, 'autosaved');
  await beat();
  await page.click('#search');
  await counted(page, 'searched');
  await beat();
  await page.click('#odd');
  await wait((e) => e.kind === 'click' && e.tab === tabId && String(e.name ?? '').startsWith('Delete'), 'the click on the oddly named button');
  // Held down as a person holds a button, rather than pressed and released
  // at once: a click is timed from its press, and the agent puts a page's
  // times on the wall clock to within a millisecond, so a press in the
  // millisecond of the submit it makes can be timed after it, and the POST
  // would be listed under the click.
  await Promise.all([page.waitForNavigation(), page.click('#save', { delay: 50 })]);
  await ready(page);
  await h.waitFor(() => armedIn(tabId, '/timeline/post'), { what: 'the agent armed on /timeline/post' });
  await counted(page, 'present');
  await beat();
  await page.click('#comments');
  await counted(page, 'comments');
  await wait((e) => e.kind === 'navigate' && e.how === 'same-document' && e.tab === tabId, 'the route to the comments');
  await beat();
  await page.click('#live');
  await counted(page, 'closed');
  await page.mouse.wheel({ deltaY: 6000 });
  await counted(page, 'more');
  await wait((e) => e.kind === 'scroll' && e.tab === tabId, 'the scroll to the end');
  await ext.mark(`walked ${token}`);
  await wait((e) => e.kind === 'mark', 'the mark');
  await ext.waitForAllRecorded(
    [
      `/timeline/edit?token=${token}`,
      `/timeline/app.css?token=${token}`,
      `/timeline/app.js?token=${token}`,
      `/image.png?token=${token}-logo`,
      `${token}-revisions`,
      'kind=timeline-autosave',
      `/timeline/save?token=${token}`,
      `/timeline/post?token=${token}`,
      `/ws?token=${token}-presence`,
      `${token}-comments`,
      `/ws?token=${token}-live`,
      `${token}-more`,
      `${token}-other`,
    ],
    { server: ref, project: PROJECT, timeout: 20_000 },
  );
  await wait((e) => e.kind === 'link' && e.at === 'form:title', 'the title linked to the form it was saved in');
  await ext.stopCapture();

  // --- what the timeline says -------------------------------------------------
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const entries = har.log.entries;
  const events = har.log._events ?? [];
  const run = (...args) => h.cli(['timeline', captureId, '--project', PROJECT, ...args], { url: ref.url });
  const text = await run('--tab', String(tabId), '--limit', '0');
  const lines = text.trimEnd().split('\n');
  const body = lines.slice(3);
  const json = JSON.parse(await run('--format', 'json', '--requests', 'all', '--limit', '0'));
  const framed = (await run('--tab', String(tabId), '--frames', 'on', '--limit', '0')).trimEnd().split('\n');
  const everyTab = (await run('--limit', '0')).trimEnd().split('\n');
  /** The lines of the block whose first line `match` finds: it, and the lines listed under it. */
  const blockOf = (match, from = body) => {
    const at = from.findIndex((l) => TOP.test(l) && match.test(l));
    if (at === -1) return [];
    const end = from.findIndex((l, i) => i > at && TOP.test(l));
    return from.slice(at, end === -1 ? undefined : end);
  };
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tok = esc(token);
  const host = esc(new URL(site.url('/')).host);

  t.section('summary');
  t.check(
    'the first lines name the capture and its policy, count what it holds, and say what being listed under an action means',
    lines[0] === `${captureId} [${PROJECT}]  policy: Light · pages blog.example.test · bodies text ≤2M · actions · credentials masked · cookies kept` &&
      new RegExp(`^${events.length} events · ${entries.length} requests · ${body.length} of ${body.length} lines · tab ${tabId}$`).test(lines[1]) &&
      lines[2] === 'a request is listed under the last action or page load in its tab that it started after, which is not to say that it caused it; "exact" and "carries" are recorded facts',
    lines.slice(0, 3).join('\n'),
  );
  t.check('nothing says that an action caused a request', !/caused by/.test(text.replace(lines[2], '')), lines[2]);

  t.section('navigations');
  const edit = blockOf(new RegExp(`navigate {2}"http://blog\\.example\\.test:\\d+/timeline/edit\\?token=${tok}" {2}"Edit post ${tok}" {2}\\(load, cause anchorClick\\)$`));
  t.check(
    'the link clicked, then the page it loaded, its document exact under it, the revisions it fetched likely, its assets folded',
    body.some((l) => /^\S+ {2}e\d+ +click {5}link "Edit"$/.test(l)) &&
      new RegExp(`^ +r\\d+ +200 GET {4}/timeline/edit\\?token=${tok} +\\+0ms {2}document · exact: navigation$`).test(edit[1] ?? '') &&
      edit.some((l) => new RegExp(`/api/items\\.json\\?token=${tok}-revisions +\\+\\d+ms {2}fetch · likely$`).test(l)) &&
      edit.some((l) => /^ +\+\d+ background \(.*\bimage\b/.test(l) && /\bscript\b/.test(l) && /\bstylesheet\b/.test(l)),
    edit.join('\n'),
  );
  const submit = blockOf(new RegExp(`submit {4}form "Edit post" {2}\\(POST /timeline/save\\?token=${tok}\\)$`));
  const post = blockOf(new RegExp(`navigate {2}"http://blog\\.example\\.test:\\d+/timeline/post\\?token=${tok}" {2}"Post \\\\"42\\\\" ${tok}" {2}\\(load, cause formSubmissionPost\\)$`));
  t.check(
    "the form's POST under the submit, likely and carrying the title; the post it was redirected to exact under the navigation",
    submit.some((l) => new RegExp(`^ +r\\d+ +302 POST {3}/timeline/save\\?token=${tok} +\\+\\d+ms {2}document · likely · carries e\\d+ form:title$`).test(l)) &&
      new RegExp(`^ +r\\d+ +200 GET {4}/timeline/post\\?token=${tok} +\\+0ms {2}document · exact: navigation$`).test(post[1] ?? ''),
    [...submit, ...post].join('\n'),
  );
  const presenceJson = json.lines.find((l) => l.type === 'request' && String(l.entry?.url ?? '').includes(`/ws?token=${token}-presence`));
  t.check(
    'the WebSocket the post opened as it loaded is listed under its navigation, likely, though Chrome names no frame or initiator for a socket',
    post.some((l) => new RegExp(`^ +r\\d+ +101 GET {4}ws://${host}/ws\\?token=${tok}-presence +\\+\\d+ms {2}websocket · likely · \\d+ entries$`).test(l)),
    JSON.stringify({ lines: post, entry: presenceJson?.entry }),
  );

  t.section('actions');
  const typed = body.filter((l) => /input {5}textbox "Title" {2}\[field=title\]/.test(l));
  const autosaveLine = body.find((l) => l.includes('/api/sink?kind=timeline-autosave'));
  const autosaveAnchor = body.slice(0, body.indexOf(autosaveLine)).findLast((l) => TOP.test(l));
  t.check(
    'the autosave under the title being typed into, likely, carrying the value as a recorded link',
    typed.length >= 2 && /fetch · likely · carries e\d+ body:\$\.title/.test(autosaveLine ?? '') && /input {5}textbox "Title" {2}\[field=title\]/.test(autosaveAnchor ?? ''),
    [autosaveAnchor, autosaveLine].join('\n'),
  );
  t.check(
    "the committed title is the value typed, and it is printed as the person typed it",
    typed.some((l) => l.endsWith(`= "${TITLE}"`)),
    typed.join('\n'),
  );
  const search = blockOf(/click {5}button "Search"$/);
  const searchJson = json.lines.find((l) => l.type === 'request' && l.entry?.op === 'graphql:SearchPosts');
  t.check(
    "the search under its click, likely, by its operation; it scored for the click's frame, which the agent and the network name alike",
    search.some((l) => new RegExp(`/graphql\\?token=${tok} {2}graphql:SearchPosts +\\+\\d+ms {2}fetch · likely$`).test(l)) &&
      searchJson?.score >= 8 &&
      searchJson.polling === 0,
    JSON.stringify({ lines: search, score: searchJson?.score, polling: searchJson?.polling }),
  );
  const comments = blockOf(/click {5}button "Comments"$/);
  const route = blockOf(new RegExp(`navigate {2}"http://blog\\.example\\.test:\\d+/timeline/post/comments\\?token=${tok}" .*\\(same-document, historyApi\\)$`));
  t.check(
    "a route a single-page app changes to is no page load: the comments asked for after it are under the click before it, and nothing is under the route",
    comments.some((l) => new RegExp(`/api/items\\.json\\?token=${tok}-comments +\\+\\d+ms {2}fetch · likely$`).test(l)) && route.length === 1,
    [...comments, ...route].join('\n'),
  );
  const live = blockOf(/click {5}button "Live"$/);
  const socketLine = live.find((l) => l.includes(`/ws?token=${token}-live`));
  const socketRef = /^ +(r\d+) /.exec(socketLine ?? '')?.[1];
  t.check(
    "the WebSocket under the click that opened it, one line for its handshake and segments",
    new RegExp(`^ +r\\d+ +101 GET {4}ws://${host}/ws\\?token=${tok}-live +\\+\\d+ms {2}websocket · likely · \\d+ entries$`).test(socketLine ?? ''),
    live.join('\n'),
  );
  const scroll = blockOf(/scroll {4}document {2}to 0,\d+ of \d+$/);
  t.check(
    'the scroll to the end, with the posts the page asked for then under it',
    scroll.some((l) => new RegExp(`/api/items\\.json\\?token=${tok}-more +\\+\\d+ms {2}fetch · likely$`).test(l)),
    scroll.join('\n'),
  );
  t.check('the mark, quoted', body.some((l) => new RegExp(`^\\S+ {2}e\\d+ +mark {6}"walked ${tok}"$`).test(l)), body.filter((l) => l.includes('mark')).join('\n'));

  t.section('polls, background and tabs');
  const requests = json.lines.filter((l) => l.type === 'request');
  const polls = (part) => requests.filter((l) => String(l.entry?.url ?? '').includes(part));
  const notifications = polls('/api/notifications');
  const unread = requests.filter((l) => l.entry?.op === 'graphql:Unread');
  // A poll is likely by its score only when it started within 100 ms of the
  // action it is under, in its frame, as a request a person repeats does: a
  // timer's can, by chance.
  const eventOf = new Map(json.lines.filter((l) => l.type === 'event').map((l) => [l.e, l.event]));
  const prompt = (l) => {
    const action = eventOf.get(l.under);
    return action && action.kind !== 'navigate' && action.frame === l.entry?.frame && l.offset <= 100;
  };
  t.check(
    'the notification polls and the unread count become polls by their third repeat, nearby, and fold; the search is none of them',
    notifications.length >= 4 &&
      unread.length >= 4 &&
      notifications.filter((l) => l.polling >= 3 && !prompt(l)).every((l) => l.label === 'nearby') &&
      unread.filter((l) => l.polling >= 3 && !prompt(l)).every((l) => l.label === 'nearby') &&
      notifications.some((l) => l.polling >= 3) &&
      unread.some((l) => l.polling >= 3) &&
      body.filter((l) => l.includes('/api/notifications')).length === notifications.filter((l) => l.tab === tabId && l.label === 'likely').length,
    JSON.stringify({ notifications: notifications.map((l) => [l.polling, l.label]), unread: unread.map((l) => [l.polling, l.label]) }),
  );
  const tabOf = new Map(json.lines.filter((l) => l.type === 'event').map((l) => [l.e, l.tab]));
  const strays = requests.filter((l) => l.under !== null && tabOf.get(l.under) !== l.tab);
  t.check(
    "no request is listed under another tab's action, and the other tab's timer requests are under nothing of this tab's",
    strays.length === 0 && polls(`${token}-other`).length >= 3 && polls(`${token}-other`).every((l) => l.tab === otherTab),
    JSON.stringify(strays.map((l) => [l.r, l.tab, l.under, tabOf.get(l.under)])),
  );
  const rows = requests.flatMap((l) => l.rows).sort((a, b) => a - b);
  t.check(
    'every request of the capture is in it once, the entries of a live channel as one',
    json.requests === entries.length && rows.length === entries.length && rows.every((n, i) => n === i),
    JSON.stringify({ requests: json.requests, entries: entries.length, rows: rows.length }),
  );
  const tabbed = everyTab.slice(3);
  t.check(
    'with both tabs, each line names its tab',
    tabbed.some((l) => new RegExp(`^\\S+ {2}e\\d+ +tab ${tabId} +click {5}link "Edit"$`).test(l)) && tabbed.some((l) => new RegExp(`^\\S+ {2}\\S+ +tab ${otherTab} +`).test(l)),
    tabbed.filter((l) => l.includes(`tab ${otherTab}`)).slice(0, 3).join('\n'),
  );

  t.section('frames, choosing lines, and what the page wrote');
  const sent = framed.findIndex((l) => new RegExp(`^\\S+ {2}${socketRef}#\\d+ +ws send {3}"\\{\\\\"type\\\\":\\\\"subscribe\\\\",\\\\"channel\\\\":\\\\"posts\\\\"\\}"$`).test(l));
  t.check(
    "--frames on gives the socket's frames, by its r and their place, the message sent and its echo",
    // The site's socket answers each message with it, after "echo:".
    socketRef && sent !== -1 && new RegExp(`^\\S+ {2}${socketRef}#\\d+ +ws recv {3}"echo:\\{\\\\"type\\\\":\\\\"subscribe\\\\"`).test(framed[sent + 1] ?? ''),
    framed.filter((l) => l.includes(`${socketRef}#`)).join('\n'),
  );
  const submitRef = /^\S+ {2}(e\d+) /.exec(submit[0] ?? '')?.[1];
  const around = (await run('--tab', String(tabId), '--around', submitRef, '--limit', '6')).trimEnd().split('\n');
  t.check(
    '--around the submit prints the lines around it, and says so',
    new RegExp(` · tab ${tabId} · around ${submitRef}; more with (--from \\d\\d:\\d\\d:\\d\\d\\.\\d{3}|--around r\\d+(#\\d+)?)$`).test(around[1]) && around.slice(3).includes(submit[0]) && around.length - 3 <= 8,
    around.join('\n'),
  );
  const liveAt = live[0]?.slice(0, 12);
  const fromLive = (await run('--tab', String(tabId), '--from', liveAt, '--limit', '0')).trimEnd().split('\n');
  t.check('--from the time of the click on Live begins with it', fromLive[3] === live[0], fromLive.slice(0, 5).join('\n'));
  const odd = body.find((l) => /click {5}button "Delete /.test(l));
  t.check(
    "what a page wrote is quoted and escaped: a name that would reverse and colour the line, and no control or format character reaches the terminal",
    odd?.endsWith('click     button "Delete \\u202epost \\u001b[31mnow"') && !/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(text + framed.join('\n')),
    JSON.stringify(odd),
  );
});
