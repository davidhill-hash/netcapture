# Browser tests

End-to-end tests of the extension in a real Chrome: the extension in this
checkout is installed into headless Chrome, records pages of a local fixture
site, and uploads to the reference server, whose copy is then read back with
the CLI. `CONTRIBUTING.md` says how to run them; this file is for writing
them.

```
test/
  site/server.mjs        the fixture site (node test/site/server.mjs serves it on its own)
  site/websocket.mjs     its WebSocket server (RFC 6455, no dependencies)
  site/server.test.mjs   the site's own test, first in every run
  e2e/run.mjs            the runner: every scenario in turn, one summary table
  e2e/lib/               the harness (import * as h from '../lib/index.mjs')
  e2e/scenarios/         one file per scenario, each runnable on its own
  compat/                checks against release 1.0.0 (see "Compatibility" below)
```

## Scenarios

| Scenario | What it checks |
|---|---|
| `smoke` | A page recorded through the popup reaches the server intact, as `list`, `index`, `entry`, `search` and `get` read it |
| `websocket` | A WebSocket's start, duration and frame times, its handshake entry and segments joined by `cli/lib/normalise.mjs`, against Chrome's own timestamps, the page's clock and the site's; a socket refused before its handshake, one entry of status 0; `index` listing each entry, and `entry` printing any of them as the whole socket |
| `default-output` | What Network only records: a page of the capture for each tab open at Start (`_baseline`), titled with its document's title or its URL, its request filed under it, and the pages it loads after titled with their documents' titles, an untitled one whose URL carries a one-time code with its URL, masked, not with the title Chrome makes of that URL; bodies of `+json`, `+xml`, script and NDJSON types and of no type at all kept under Text only (a vendor `+xml` type, which Chrome reports as it is: it reports `application/atom+xml` as `text/plain`); a revalidated `304` with the body Chrome kept, read as a `200` by the normaliser; a WebSocket as a handshake entry with the headers on the wire and segments filed while it is open (by size, then by their 10 s timer) and at its close, each frame at a wall-clock time within its segment, a text and a binary frame over 65,536 bytes clipped and marked `_truncated`, the binary one still decodable; an `EventSource` as a handshake entry and segments of its messages, the last ending with the page's close |
| `worker-restart` | The service worker stopped mid-capture, with every tab and with the active tab only: the capture resumes with its settings, chunk numbers continue, nothing is lost or sent twice, redaction holds; the harness stops a worker that a second puppeteer session holds |
| `bodies-at-stop` | Stop while a 5 MB body is being read and a slow response is still on the wire: the body is kept, the slow request is marked, Stop stays within its grace period |
| `stop-no-reattach` | Nothing is attached or recorded once Stop has begun: new tabs and navigations during Stop and the drain after it, and a Stop sent to a worker still resuming after a restart |
| `two-phase-stop` | Stop answers before the upload it leaves, which runs afterwards under the keepalive; a capture started, and stopped, while the one before is still uploading; a worker restart while that upload waits on a chunk sent before Stop, which the next worker sends again exactly as pinned, with what was recorded since under the next seq, and without attaching anything |
| `leftovers` | Entries a failed upload leaves after Stop: Push now, Save .har, and a new capture started while they wait, with the popup's waiting list and its Save .har and Discard |
| `oversized-413` | Entries larger than the server accepts: cut before they are sent when the handshake gives the limit, so that nothing is refused, and after a refusal by a server whose limit went down or by a proxy's; uploaded, nothing stuck |
| `upgrade-from-1.0.0` | A profile used by release 1.0.0 upgraded in place: its leftovers, which cannot be uploaded, and a capture still recording; the popup's one-time notice that credentials are now masked |
| `attach-behaviour` | New tabs, other DevTools clients, and tabs Chrome refuses to let the extension attach |
| `entry-facts` | The facts an entry carries about its request (`_requestId`, `_loaderId`, `_target`, `_prerender`, `_operation`, `_methodOverride`, `postData._encoding`) on pages built to produce each, as the server's HAR has them; the HAR is valid, index rows carry the join fields of the events feature (`page`, `frame`, `req`, `initiator`, `op`, `target`) exactly as the entries have them, and release 1.0.0's CLI reads the capture the same; the application keeps them too. A frame and a worker still name themselves after a worker restart |
| `blob-reads` | A blob served with `view=blob`, a document with a script, opened in a tab with the secret: bytes of no type, an attachment, nosniff and a sandbox policy, which Chrome saves whole under its digest's name, the tab staying where it was and nothing of the document running or loading, and keeps none in its cache, so that a fetch of the blob without the secret is refused; and on the application, the web UI's entry panel showing a JSON response and a document that blobs hold, read as stored (`view=entry&blobs=refs`) and from their blobs with `view=blob`, as text, and the start of a body of megabytes with its size. Against servers with the blobs feature listed, the capture uploaded through the protocol, so that its blobs are the documents the scenario chose |
| `chunk-views` | A capture uploaded in several chunks reads back chunk by chunk, through `view=chunks` and `view=chunk`, as the HAR download and the streamed index give it: every entry once, in order, and the same pages. Servers with the events feature hold no events for it, list none and download no `_events`. Servers with the blobs feature hold no blob and no refs for it, and the policy pinned at Start says whether the server offered blobs; the reads are the same whether the chunks are stored gzipped, as the application stores them with blobs, or as they are. Against the reference server, and the application when it is built, with blobs and without |
| `blobs-upload` | Bodies stored once, with every body kept and no limit (Custom: All, No limit) chosen in the popup, against a reference server that offers blobs: the policy pins them, with frames up to 1 MiB; the popup counts the blobs waiting, and says how much the extension keeps in this browser; `have` comes first, each large body is uploaded once, a binary one of 5 MiB included, the same body fetched twice once, and the chunk that refers to them only after; every chunk's reply counts its references; the server gives every body back whole, a POST of 2 MB and a frame of 200,000 characters included, with `_blob` beside a body a blob holds; nothing is left in the browser once the capture is finished. A second capture of the same bodies uploads none. A server that stops counting references has the chunk sent again under its seq with its bodies inline, and no reference after. A server without blobs gets every body inline, as before. A capture whose blobs the storage is too busy for (503) waits with them, which the popup counts, Save .har puts them back from the browser through an object URL, a worker restart and an extension reload keep them, and Push now uploads each once the storage takes them; no blob record outlives its finished capture |
| `recording-settings` | What to record, chosen in the popup and in Settings: settings of release 1.0 read as the record they make and mirrored back, Network only and Custom with No limit, a choice made in the popup while Settings is open, which Settings shows and its Save keeps, more than 100 selectors never described refused there, with a message, and 100 saved, and what each keeps of a JSON body over 2,000,000 bytes, a binary body and an image; the popup showing no size of what this browser keeps after a Network only capture; request bodies of 2,000,000 bytes, a fetch's and a form submission's, kept whole under Network only, though Chrome is told to hand over 1,000,000 bytes with a request; the policy pinned at Start, shown while recording whatever Settings say, and kept by a server with the policy feature and, as a proxy in front of one without it sees, not sent to that one |
| `masking` | Credentials typed into a login form sent with POST and with GET, or sent in a JSON body (also one sent as urlencoded, as jQuery sends it, and one in a FormData's Blob part), a text/plain form body, a GraphQL string argument, a card form, a query string, Basic credentials, a WebSocket frame (a card number followed by its security code included) and an XML login body (a password split over a CDATA section, a PIN in JSON in an attribute, a card number written as character references), are nowhere in the extension's storage or the server's HAR, and every byte around them is as the site received it; with Actions on, a password typed on a page that sends it as XML under names that say nothing of it, through XMLSerializer, as decimal and hex references and in CDATA sections, is masked in each, also in a body over 1,000,000 characters, which is not parsed, and as JSON in a FormData's Blob part, and so is one typed on a page in windows-1252, whose urlencoded, text/plain and multipart forms Chrome writes in that charset, with character references for the letters it has not, and hands over as bytes, beside a password of the page's own; with Mask credentials off they are recorded as sent. The popup's one-time notice stays hidden once OK is clicked, also from a refresh under way |
| `page-events` | Page activity with Actions on, as the server, the CLI and the HAR download give it back: a tab open at Start, a link, the back/forward cache, a form redirected after its POST, a navigation of the browser's own, a pushState route and a fragment (each with its title, cause, type and document request, joined to the requests by `req`, `page` and `frame`), dialogs and a masked password prompt, the prompt to leave a page, a `confirm()` still open at Stop, a popup tab, Mark, a page that speculation rules ask Chrome to prerender (no navigation before it is shown), and the session and gap of a worker restart and of an extension reload, after which recording goes on |
| `page-agent` | The page agent with Actions on: the popup's Pages line keeping two sites typed while All sites is checked and unchecked again, which Start pins and the line shows while recording; injected into a tab open before Start and registered for documents loaded since, armed only on the page sites, dormant in every frame of a tab of another site loaded since Start, a frame's first click there included, and absent from the netcapture server's frames; its descriptors checked element by element in its own world (names by content, aria-label, value and label, context, a masked form action, open, closed and slotted shadow DOM, elements Settings never describe, with selectors Chrome reads only by closing them listed before the others, and the controls beside them, whose rows, list items and names leave them out, an editable region, and the link, mention chip and list item of an editor, none of whose text is read); clicks (right, double, from the keyboard), keys (never a typed character, only Enter and Tab in a password), submits by Enter and by a button, and of a form with no action under a `<base>` elsewhere, scrolls of an element and of the page, a submit in an open shadow root and a scroll in a closed one, whose events stop at the root, a scroll held for its second sent before the next click and one still held when the page goes away, and clicks in a frame of the same site and an out-of-process one, each with the debugger's frame id, the first described again once arming brings the ignore list, a frame's click on a route the exclude filter leaves out not recorded, nor one in the srcdoc and data: frames of a frame it leaves out, a page loaded at a view it leaves out armed once its route moves on to one it does not, and in two frames inside an element never described, of the page's origin and of another, clicks with nothing of what they show; no untrusted click recorded, what is typed only in input events, and no password or card number anywhere; the extension's storage, where the ingest secret is, unreadable from the agent's world; the agent carrying on after a worker restart and replaced after an extension reload; Stop disarming every agent and unregistering the script; the CLI's lines |
| `agent-cost` | What the page agent's listeners cost on the main thread, on a server-rendered table of 500 posts and a client-rendered app of 2,000 cards: 150 clicks, 75 keys, the scrolls and 50 characters typed into a search field on each, as is and with the CPU slowed four times, and a descriptor timed alone; printed as notes and written to `agent-cost.json`, the numbers docs/extension.md gives. `AGENT_COST_ROUNDS` sets the clicks |
| `outline-cost` | What an outline costs on the main thread, with Standard on, on the large pages of the fixture site: a table of 3,000 rows that changes every animation frame, the same rows as elements with no role and as bare nested elements, an admin table of 500 posts, and an app of 2,000 and of 20,000 cards: `outline()` timed in the agent's world as is and with the CPU slowed four times, and the outlines the agent takes after clicks while recording, as it measures them; the storm outlined 3 seconds after its click as it never settles, a frame's outlines cut short twice as far apart each time, none over its budgets. Printed as notes and written to `outline-cost.json`, the numbers docs/extension.md gives. `OUTLINE_COST_RUNS` sets the calls |
| `page-inputs` | What is typed, chosen, picked, dropped and dragged, with Actions on: fields named in every way (a label for it and around it, aria-label, aria-labelledby, a placeholder, a title), the last one typed into committed before the click that follows, a key pressed in a field after its commit, a field left alone committed after a second and one still being edited by Stop, a select chosen by typing, a checkbox and radios (one chosen again), fields in open and closed shadow roots, a chat that sends the same message twice, a file picked and one dropped (names, sizes and types, no path, no contents), on a drop zone and on file inputs, typeahead and autosave requests, an editable region, a custom combobox's option, clicked and chosen with Enter through `aria-activedescendant`, an option and an editable region holding text never described, a listbox inside it, an HTML5 drag and a pointer drag (and no click for it), and a slider's thumb and a field's text selection that are none; then credentials on screen and in the network: a password on both sides of a Show button, which an API echoes back in its response body, a PIN by its name, a security answer by its label, a memorable word chosen from a custom listbox, a card number in a note, at the start of a long letter, typed with a pause before its last digit, and over four boxes, named as a card's and named nothing, the number in those named nothing handed to the service worker at its last digit, before the page's own listeners, a password a script filled in with its own events, in a form and outside any, a card frame of another origin, and a one-time code over six boxes sent as JSON, in an X-Verify header and in a GET form's URL, whose redirect keeps it in its query and whose page's Referers carry it, as does its form without an action, and one the page sends by itself over a WebSocket and with fetch the moment its last digit is typed or it spreads one dropped on its boxes. Each masked as `{masked}` in its input, and wherever the page sends it under a name that says nothing, and nowhere in IndexedDB, what the server stored, its HAR or `netcapture events`; with Mask credentials off, all recorded as typed and sent |
| `value-links` | Which value typed or chosen went out in which request, and where, with Actions on: a title, a select and a checkbox saved as a JSON PATCH, the title autosaved while it was typed (`typing`), a comment POSTed urlencoded, a typeahead asked for the first three characters of what was typed (`prefix`) and for the whole, and asked again after the field was typed into again, which links only to the new value, a caption and a file's name in a multipart upload, a message sent as a WebSocket frame (`ws:0:$.text`), which `netcapture entry` prints in its place when given the row `fields` names, a GraphQL mutation's variables, a password sent under a name that says nothing of it, linked as masked, and a paste that is a fresh tab's first edit, which its page asks for before the agent has reported the edit; no link holds a value, the password is nowhere the extension, the server or the CLI keeps or prints it, and `netcapture fields` prints the map |
| `outline` | What an outline holds (`extension/page/outline.js`), node by node in the agent's own world, on a checkout page: landmarks, headings at their levels, text kept only in main, forms and dialogs, an element never described as a node that says so, a named form with its method and masked action, fields by their labels with their values, states and an invalid one's message (the browser's own once a person leaves it invalid), a password, a PIN, a card number and split boxes masked, a select, a checkbox and radios in a fieldset named by its legend, a long value clipped, what is hidden every way left out, also from the text, rows and names it is inside, implicit buttons, and an element with onclick around a section that is none, a link's masked path, boxes only on what a person acts on, a table's header and first 20 rows, also of one whose rows begin with a row header, and a list's first 50 items with how many more, open and closed shadow roots and a slot, a form-associated custom element, a custom combobox and listbox, one whose choices are credentials named by role only, an editable region and a frame; the same outline for the same page; Mask credentials off; and each budget (elements, nodes, bytes, time) reached and said |
| `standard-outlines` | The Standard preset, chosen in the popup's Record choice, and read back with `netcapture outline`: a shop page open before Start outlined at its load, naming its `existing` navigation; an outline after a click that shows a dialog by changing a class, naming the click, and one after a click that changes nothing, the same as the one before; an outline after a filter commits and the page narrows its list, naming the commit; a pushState route outlined once the new view has settled, with its form and its card frame; that frame, of another origin, armed by a person's first click in it and outlined after it and after Check, its card number masked; Snapshot now, from the popup, naming its mark, a password typed into a masked field changing nothing of it; a tab opened while recording outlined at its load and at the next page's, and at a page shown again from the back/forward cache, naming its navigation how back-forward; Stop outlining every armed frame; no outline cut short, each within 30 ms; the card number and the password nowhere stored; and `events --kind outline`, `outline` by default, `--at` an event and `--frames all`, and `timeline`; then on the client-rendered site, app.example.test, its views in a shadow root outlined at its load, a modal shown by removing a class after a click in that root, and a hash route, read back with `outline` |
| `outline-agent` | The page agent's outlines across the captures a page lives through: a capture started over a page still open, whose outlines reached a budget in the capture before, outlines it at once as a load, at the pace of a fresh document; an outline an agent held for a port that did not answer when Stop came is not recorded by the next capture; of two clicks closer than the pace, the first's outline recorded as skipped for the rate, naming it; Stop while an outline waits for an idle callback cancels no timer of the same number; a page shown again from the back/forward cache in a later capture, one left under Outlines alone with its clicks recorded under Light, one left under Light outlined as a load under Standard; with Outlines alone, the load, route, Snapshot now and Stop outlines only, no listener for an action and no action recorded, and a password typed into a sign-in rendered after arming, shown as text by a toggle and echoed by the page, masked in each outline and nowhere stored |
| `snapshot` | What a snapshot holds (`extension/page/snapshot.js`), rule by rule in the agent's own world, on a page of every kind of element, sheet, field and frame it rewrites, read as text and parsed back by `DOMParser`: the doctype, charset and snapshot meta first, the page's own charset left out; scripts, handlers, `javascript:` URLs, `<base>`, `<meta http-equiv>`, preloads, `integrity`, `nonce`, `ping` and `srcdoc` removed, and the page's own `data-nc-*` attributes; objects and embeds as placeholders of their size; links, an image map and SVG links moved to `data-nc-href`, a form's action, an empty one the document's URL, and a formaction moved, all absolute against the `<base>`; images, srcset, a redirected image, `blob:` and `data:` images under and over 256 KB; linked sheets in the resource layout with their query after `%3F`, an extensionless one, one of another origin; url() in style attributes and sheets, against the base and the sheet; a style from its rules, a rule inserted by script and a string that would close it written with `\3c `; `:defined` rewritten; a style over 16 KB hoisted into a part and a smaller one inline; adopted sheets of the document and of a shadow root; open and closed shadow roots as declarative templates; form state with credentials masked as eight bullets, split boxes, a select named as a PIN, hidden inputs and a meta holding tokens, and with masking off; fields named as a form's own properties; long runs of a list and a table collapsed; an element never described as an empty one of its size; the scroll anchor and a scrolled element; frame placeholders by index in `window.frames`, every frame serializing itself with its path, a card frame of another origin masking its fields; canvases encoded to WebP, tainted, blank and past the pixel cap; a linked sheet a script changed written from its rules, one a redirect moved with its own URLs resolved where it was served from when the worker says so, the sheet cache naming a stored part by its digest within a capture and not across captures; and the time, element and character budgets, checked with a clock that jumps, each closing what is open |
| `snapshot-cost` | What a snapshot costs on the main thread (`extension/page/snapshot.js`), on the fixture site's large pages: an admin table of 500 posts, an app of 2,000 and of 20,000 cards with shadow DOM, a table of 3,000 rows that changes every animation frame, the same rows as bare nested elements, and the snapshot cases page: `take()` timed in the agent's world, a first call of a capture and 20 after it, as is and with the CPU slowed four times, `finish()`, which encodes the canvases, and the snapshots the agent takes while recording, as it measures them itself. Checks the median walk within 60 ms of its 250 ms budget (240 ms slowed), long runs counted and not walked and most walks of them not cut short, canvases encoded after the walk, never by one call, which a loaded machine can pause; the numbers are notes, and `snapshot-cost.json` in the run directory, which docs/extension.md gives |
| `full-site` | A walk of the fixture site with snapshots on, chosen as Custom in the popup (every body with no limit, Actions, Outlines, Page snapshots, Screenshots and Reload open tabs at Start), since the Full site preset is not offered yet, against the reference server with the blobs feature: the popup's note that screenshots are not masked; the page open before Start reloaded; snapshots at its load, with a screenshot, after a dialog shown by removing a class, by Snapshot now, after a script changed the sheet a redirect moved, whose own URLs it resolves where it was served from, its frames' answers held past the second the worker waits for them, so that it is recorded without them, and at Stop, none of a tab within 2 seconds of another; read back with `netcapture snapshot`, whose folder is the page stitched from its frames by their index paths, the card frame of another site with its fields masked, the ad-like frames placeholders, its stylesheets and an image behind a redirect as files, an @import and a font only a stylesheet names, each behind a redirect, among them, a CSP in every document, and which, opened from `file://`, shows the page styled and the card frame inside it, runs no script and loads nothing from the network; `netcapture screenshot`'s WebP; no credential of the page in a snapshot or an event, the secret nowhere on the server, a small stylesheet a blob put back in the HAR; and, when the application is built, its web UI's Snapshots tab over the same data, listing the snapshots, rendering none, and saving one as a ZIP of the CLI's folder |
| `background-stream` | The background stream, chosen as Custom in the popup (Console: Browser messages, and Storage), since the Full site preset is not offered yet, on the fixture site's `/storage` page: the popup's note beside Storage; that Chrome refuses the extension's debugger the DOMStorage and IndexedDB domains, a documented limitation (design 18, risk 7); localStorage and sessionStorage as the page left them, a value under a credential key, a JSON leaf of one, a card number and every state of a password the page stored as it was typed masked, its first three characters read on their own and the baseline read again after a worker restart included, a sign-in token kept, a value over 8 KB by its length and digest; the schemas of a database, its stores, key paths, indexes and record counts, and of one created and deleted while recording; a page's upgrade that outlasts the agent's wait to open its database, after which the page's delete goes through unblocked; a card frame inside an element Settings say never to describe, armed as such once a person acts in it, of which no storage or database is recorded; the browser's message that the page's CSP refused an image, the password in its URL masked, and no message of what the page's scripts logged; cookies with their attributes, one Chrome refused and one it withheld, without its value; `events` and `timeline` lines; nothing masked or never recorded (a database's records, what scripts logged) anywhere in the HAR download, the server's files or the extension's store. A second capture starts over a page holding a password typed before it, masked in its baseline. Then what reading storage costs, on pages holding 1 and 2 million characters of it, with databases of 500,000 and of 20,000 records, as is and with the CPU slowed four times: the agent reads at most once a second, a small share of the main thread, and reads the schemas again as the list of databases changes; on a third page, with a password typed before Start and three values of 200,000 characters full of escapes written again at each change, one holding the password URL-encoded, the agent hands the masker that one alone, at most one value a read, as it says of itself, and reads less often as a read costs more, so that its share holds whatever the machine's speed, and the password is nowhere in the capture; its count of either store stops at its cap and says so, in what it reads and in the capture, and holds the larger store no longer than the smaller, which no machine's speed changes; the numbers are notes, Chrome's own count of each store among them, and `background-cost.json` in the run directory, which docs/extension.md gives |
| `light-timeline` | The Light preset, chosen in the popup's Record choice, and read back with `netcapture timeline`: a link to an edit page (its document exact under the navigation, the revisions it fetched likely, its stylesheet, script and image folded), a title typed and autosaved (the autosave under the input, carrying the value), a GraphQL search under its click (scored for the click's frame, which the agent and the network name alike), a form POSTed and redirected (the POST under the submit, carrying the title, the post exact under the navigation), a route the post changes to with pushState, which loads no page, the comments asked for after it under the click before it, a WebSocket the post opens as it loads under its navigation and one under the click that opened it, listed though Chrome names no frame or initiator for a socket, and its frames with `--frames on`, a scroll that loads more, and a mark; the page's notification and unread-count polls, over the same GraphQL endpoint, nearby and folded from their third repeat, no request under another tab's action, every request listed once, `--tab`, `--around` and `--from`, and a button name a page wrote to reverse and colour the terminal's line, escaped |
| `events-held` | Page activity a server does not keep: to release 1.0.0's reference server, and to one whose events feature is turned off mid-capture. The popup's notes before Start and while recording, and the whole popup painted as Start and Stop answer, uploads without events, the waiting list, Save .har's `log._events`, the `server-unsupported` gap, and the next Start discarding what was kept |
| `web-timeline` | The web UI's capture view on a capture recorded to the application with Standard, on the fixture site's `/hostile` page, which writes HTML, a script and terminal escapes into its title, heading, a button's name, a form, a field's label and name, a request's query and a WebSocket frame: opened while it records, a Refresh shows the socket open in Requests with the segment its close filed, and brings the Timeline to what `netcapture timeline` prints of it then, no event twice, reading only the events after the last it had; the capture opens on its Timeline, whose lines and summary are those `netcapture timeline --limit 0` prints, a navigation dividing it and the mark highlighted; the header prints the policy line `index` prints; the click's panel shows its target's descriptor with its escapes written out, the requests after it, and the outline after it as `netcapture outline` prints it; the note's panel its value and the request it was sent in; an open panel stays open, read once, while a filter moves its line and through a Refresh that brings nothing new; the Requests tab has the op column and the socket's handshake and segment as one row, which opens joined; a capture recorded Network only opens on Requests. Nothing the page wrote ran or became an element, no escape or reversing character reached the screen, the page's policy refused nothing, and it refuses a handler in markup put into the page. Answered in the page's place as a failing server would: a capture whose events cannot be read shows its Requests, its Timeline saying why, an outline that cannot be read says so where it goes, and a capture first read with nothing to say it recorded page activity opens on Requests and stays there through the Refresh that says it did, and a server without the events views has only Requests, with no Op column. Needs the application built |
| `endpoints` | The fixture site's shop walked through with Network only and with Light: its page load (a cart, an order list, an order by the id the list gave, GraphQL, a beacon to another origin, a WebSocket's two events and an event stream), a typeahead, a customer found, saved and refused, two orders placed and read by their new ids, a 404, an order's page and a sign-in form POSTed and redirected; both reach the server, the Light one with its page activity, and the password typed is in neither. Read back with `netcapture endpoints`, `endpoint`, `channels` and `export --format openapi`: each endpoint once across both captures, the orders' path templated by the ids in it, the order's id from the list or the order just placed and the CSRF header from the page's meta tag, the Light capture's requests filed by its navigate events as the Network-only one's by its pages, the origin that serves no pages, the socket's and the stream's messages, an OpenAPI 3.1 document of the shop's origin with every path parameter declared, and the password nowhere. With `ENDPOINTS_FIXTURES=1` it writes the two captures to `cli/tests/fixtures/`, each host's port made the site's default, for the CLI's tests |
| `screens` | The fixture site's blog admin walked through with Standard: its dashboard, a hash route opened there, a clickable anchor (`href="#"`) that a handler on its paragraph answers, the posts searched with a GET form the page answers itself, a post's edit page previewed with its anchor and saved, a multipart form POSTed with `_method=patch` and a CSRF token and redirected to the dashboard. Read back with `netcapture screens`, `screen` and `coverage`: the dashboard, its route, the posts and the edit page by its template, with their visits; the edit page's form with its override, fields, CSRF field by name only and its submit; and coverage naming the clickable anchor and the scripted button never clicked, once each though the dashboard's route showed them too, the links never followed (a hash route, the settings, the authors' pages by their template), the Archive form and the Delete link (`⚠ destructive`) never sent and the checkbox the save did not carry, and skipping the other site, the mailto: link and the logout; the title typed and the CSRF token's value nowhere they print |
| `wacz` | A capture of the fixture site's archive page, with every body kept, exported with `netcapture export --format wacz` and read back record by record: each index line's offset and length a gzip member holding one record, its digests right, and `unzip -t` when the machine has it; a stylesheet revalidated on the second visit, which Chrome reports as a `304` with the body it kept, written as the `200` it stands for; a gzip-compressed script and a text in windows-1252, which Chrome hands over decoded, written as their text in UTF-8 with the headers that say so; an image behind a redirect; a JSON POST and a urlencoded PUT keyed by what the site received, as ReplayWeb.page looks them up, and a POST to another origin; its preflight, beacons and aborted requests left out and listed; the sign-in POSTed with its password masked, and the page it loaded not among the pages; the session cookie and the password nowhere, the cookie kept with `--secrets keep`; and the same records from the capture's HAR with `--file` |
| `self-record` | The server a capture uploads to is never recorded: tabs showing its web UI are never attached, a recorded tab that goes there is let go, its frames in recorded pages leave nothing, and the secret is nowhere in the HAR. Against the reference server, and the application when it is built, each of which refuses to be framed (`frame-ancestors 'none'`): their frames show Chrome's error page, their document requests made and left out all the same |

## Compatibility

`test/compat/` checks this checkout against release 1.0.0, whose files are
exported from the `v1.0.0` tag:

| File | Run by | What it checks |
|---|---|---|
| `old-verify.mjs` | `npm run test:compat` | Release 1.0.0's conformance suite passes against the reference server and the application, each also with the blobs feature listed |
| `old-cli.mjs` | `npm run test:compat` | Release 1.0.0's CLI lists, indexes, reads, searches, downloads and imports captures on both, the capture uploaded by this checkout's upload client with a policy and with events, which the download carries; and on both with the blobs feature listed, with its bodies stored as blobs, which its `entry` and `get` read whole and its `import` uploads inline |
| `new-verify-old-server.mjs` | `npm run test:compat` | This checkout's conformance suite against release 1.0.0's reference server: only the `v1 clarifications` fail, the sections for the policy and events features and the chunk views are skipped, and a capture the server held is left as it was |
| `new-cli-old-server.mjs` | `npm run test:compat` | This checkout's reports against release 1.0.0's reference server, which has no chunk views: `endpoints`, `channels`, `screens`, `coverage` and `export --format openapi` read a capture through its HAR download, a piece at a time, say of it what they say of the same HAR read from a file, and read only the listing when run again; `export --format wacz` writes the records, pages and list of the same HAR read from a file; `gc` and `gc --list` say the release keeps no blobs, and exit 1 |
| `old-reference-server.mjs` | `npm run test:browser` | This checkout's extension records to release 1.0.0's reference server |
| `old-extension.mjs` | `npm run test:browser` | Release 1.0.0's extension records to this checkout's reference server, and to the application when it is built, both with the events feature, whose replies it ignores |

## Writing a scenario

A scenario is a file in `scenarios/` that calls `h.scenario(name, body)`. The
runner finds it there. Start from `smoke.mjs`.

```js
import * as h from '../lib/index.mjs';

await h.scenario('example', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: 'acme-shop' });
  const page = await h.openPage(browser, site.url('/blank'));
  await ext.startCapture({ label: 'example', project: 'acme-shop' });
  await page.goto(site.url('/fetch-page?token=abc'));
  await h.pageDone(page);
  await ext.waitForEntries(3);
  const { state } = await ext.stopCapture();
  t.check('every request was uploaded', state.uploaded === 3, `uploaded ${state.uploaded}`);
});
```

- **Checks are soft.** `t.check(name, pass, detail)` records a result and
  goes on, so one run shows every failure. A thrown error ends the scenario
  as a failed check of its own. Put what was observed in `detail`: it is what
  a failure in CI shows.
- **A documented Chrome limitation is reported, not failed:**
  `t.limitation(name, showed, detail)`, for behaviour that
  `docs/extension.md` lists under Limitations.
- **Wait for events, not for time.** Wait for the state a step changes:
  `ext.waitForEntries(n)`, `ext.waitForRecorded(url)`,
  `ext.waitForAllRecorded(urls)`, `ext.waitForAttached(tabIds)`,
  `ext.waitForPersisted()`, `ext.waitForPopup(predicate)`,
  `site.waitFor(predicate)`, `proxy.waitFor(predicate)`, or `h.waitFor(fn)`
  for anything else. The one exception is checking that something does _not_
  happen, which has no event: `h.observationWindow(ms)`, with a comment saying
  what the window gives time for.
- **Requests are counted exactly.** Every fixture page declares an empty
  favicon, so Chrome requests none, and a page makes exactly the requests its
  source shows. Do not navigate a tab to a document that is not HTML (JSON,
  an image): Chrome then requests `/favicon.ico` for it. Fetch such a URL from
  a page instead.
- **Use the fixture site's names** (`site.url('/path', 'app')`). The hosts
  `blog`, `pay`, `cdn` and `app` under `example.test` are separate origins of
  one site; the site's address (`http://127.0.0.1:<port>`) is a different
  site. Pages that a scenario needs go into `test/site/server.mjs`, with a
  check in `server.test.mjs`.
- **Look for a short value only where values are written.** A port, a
  digest or a run's token can hold any few digits, as a security code or
  the start of a card number: search a snapshot for them with
  `h.withoutUrls(html)`, which leaves out every URL it names, and search for
  a whole value everywhere. The snapshot and full-site scenarios put such
  digits into their token, so that a check that searches URLs fails every
  run, not one in a thousand.
- **Neutral names**: projects such as `acme-shop` and `blog`, hosts under
  `example.test` or `example.com`.

## The harness

Everything is exported from `lib/index.mjs`.

**Processes** (`processes.mjs`). Everything the harness starts is registered
with its PID and stopped by that PID only, by `cleanup()` at the end of a
scenario, on SIGINT and SIGTERM, and with SIGKILL on exit. Browsers and
servers already running on the machine are never touched. `newDir(name)` makes
a directory in the scenario's run directory; `newProfileDir()` a Chrome
profile there. `REPO`, `EXTENSION`, `SECRET`, `EXTENSION_VERSION` and
`PACKAGE_VERSION` name what is under test.

**Servers** (`servers.mjs`). `startReferenceServer({ dataDir, env, script,
port })` runs a reference server on a free port of 127.0.0.1 (`script` runs
another release's). The reference server listens on every interface by
itself, so it is started with `listen-preload.mjs`, which binds it to
127.0.0.1 and reports the port it got. `startApp({ dataDir })` runs the built
application. `startIngestProxy({ target, hold, refuse })` puts a proxy in
front of either that logs every ingest request (op, seq, entries, the
payload's top-level fields, status, the digests of a `have` and a `blob` and
those a chunk's entries refer to, and the server's reply),
and can hold some back, for a time or until a promise the scenario resolves,
refuse them, or answer the client with another reply than the server's. `startFixtureSite()` starts the site on
free ports. `serverIndex()` reads a capture's index from the API.

**Chrome** (`chrome.mjs`). `launchChrome({ extension, profileDir,
keepProfile, args })` starts headless Chrome on a new profile, with
`--host-resolver-rules` mapping `*.example.test` to 127.0.0.1, and installs the
extension. `CHROME_PATH` chooses the binary. Chrome's output goes to
`chrome-<n>.log` in the run directory, and the extension's service worker
console to `worker-<n>.log`. `openPage()` opens a page in a window
of its own; `pageDone(page)` waits for a fixture page's script to finish.

**The extension** (`extension.mjs`). `ext` drives the extension as a person
does: `startCapture()`, `stopCapture()` (which waits for the upload Stop
leaves, unless told not to), `pushNow()`, `pickProject()`, `chooseRecording()`
(Actions and Outlines included), `mark()`, `snapshotNow()`, `saveHar()`,
`discardWaiting()` and `dismissMaskNotice()` click the real popup;
`choosePages()` chooses the sites in its Pages line, and `readPopup()` reads
what it shows, its list of captures waiting to upload, its Record controls,
the Pages line, the events and blobs waiting counters, Mark and Snapshot now, the notes that page
activity stays in the browser and that credentials are now masked, and the
privacy line included. It also reads what the extension holds: `status()`,
`recorderState()`, `queueCounts()` (with each capture's own counts in
`byCapture`, the blobs whose payload it holds among them), `queuedEntries()`, `queuedEvents()`, `capturedEvents()` and
`waitForEvent()` (page activity, queued or on a server), `storedText()` (every
IndexedDB store and chrome.storage.local as one text, blobs' payloads
included, to search for what must not be there), `attachedTabs()`, `tabIdOf(page)`, `waitForDrain()`,
`keepaliveOpen()`, and `evaluate(fn)` runs code in the service worker.
`restartWorker()` stops the worker as Chrome's idle eviction does and waits
for the next one; `reloadExtension()` reloads the extension as an update does,
which also detaches its debugger sessions, closes its pages and clears its
session storage.

**The CLI** (`cli.mjs`). `cli(args, { url })` runs the CLI with the server and
secret in an otherwise empty environment, so it never reads a `.env` file.
`cliGetHar()`, `parseList()` and `parseIndex()` read its output.

**Releases** (`release.mjs`). `exportRelease(dir, paths)` exports files of
release 1.0.0 from its git tag with `git archive`, which writes nothing to the
repository. A clone without tags needs `git fetch --tags`. A release's CLI
and conformance suite are exported as `RELEASE_CLI_PATHS`, with
`extension/`, which the CLI imports from 1.1 on.

## Why the harness works the way it does

1. **Chrome ignores `--load-extension` from version 137 on.** The extension
   is installed with `Extensions.loadUnpacked` over the pipe transport, which
   needs `--enable-unsafe-extension-debugging`.
2. **A hidden tab hangs puppeteer.** A background tab gets no rendering
   frames, so `page.click()` and `waitForFunction()`'s default polling wait
   until the protocol timeout. Every page gets a window of its own, and
   `waitForFunction` is given `{ polling: 50 }`.
3. **The popup and the messenger are opened by the worker, unfocused.** In
   headless Chrome the current window is the most recently created focused
   one, and Start records the active tab of the current window. A window
   created with `focused: false` leaves the page under test active, as a real
   toolbar popup does. Open the page Start should take last.
4. **`chrome.debugger.getTargets()` says `attached` for any client,**
   puppeteer included. `attachedTabs()` sends a no-op command to each tab from
   the worker instead, which only the extension's own sessions answer.
5. **The real popup polls the worker every second,** which keeps it awake.
   Close it (`closePopup()`) before anything that depends on the worker being
   left alone.
6. **Idle eviction does not happen under puppeteer:** its session on the
   worker keeps it alive. `restartWorker()` stops it explicitly, after
   detaching that session: Chrome keeps the target of a worker that stops
   with a session attached, and gives it to the worker when it starts again.
   puppeteer can hold a second one, which an extension page's auto-attach
   opened while puppeteer was attaching to the worker itself, and
   `restartWorker()` detaches that too.
7. **The popup lags the worker by up to a second.** Use `waitForPopup()`.
8. **The recorder writes its counters to storage on a 400 ms timer.** A worker
   stopped before that resumes with older counts, which real eviction, after
   30 idle seconds, never does. `waitForPersisted()` before `restartWorker()`.
9. **Chrome does not keep an extension loaded with `loadUnpacked` across a
   browser restart,** and the profile keeps the old service worker
   registration. `upgrade-from-1.0.0.mjs` loads the extension again from the
   same directory, so it keeps its id, after unregistering the old worker.
10. **Chrome reports no close for a WebSocket whose page is left,** so the
    recorder files such a socket only at Stop. A scenario that needs a socket
    filed before Stop closes it from the page.
