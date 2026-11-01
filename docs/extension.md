# Extension

The netcapture extension records network traffic in Chrome through the DevTools
protocol, and with **Actions** on what happens on the page, and uploads it to a
netcapture server.

- [Install](#install)
- [Record a capture](#record-a-capture)
- [Projects](#projects)
- [Settings](#settings)
- [What is recorded](#what-is-recorded)
- [Page activity](#page-activity)
- [Credential masking](#credential-masking)
- [Reliability](#reliability)
- [Permissions](#permissions)
- [Limitations](#limitations)
- [Source layout](#source-layout)

## Install

The extension is loaded unpacked; it is not distributed through the Chrome Web
Store. It needs Chrome 125 or later, or another Chromium-based browser of that
version: it records frames and workers through the debugger's flat sessions,
which Chrome 125 introduced. An older version refuses to load it.

**From a server (recommended).** Open the server's front page and click
**Download the extension**. The archive is preconfigured with that server's
address.

**From source.** Use the `extension/` directory of a clone of the repository.
No server address is preconfigured.

Then:

1. Unzip the archive, if you downloaded one.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the folder.
4. Open the extension's **Settings**. Enter the **Ingest secret** (the server's
   `NETCAPTURE_SECRET`) and, if it is empty, the **Server base URL**.

Until both a server and a secret are set, the popup shows a notice and captures
stay in the browser. They can still be exported with **Save .har**.

To update the extension, download it again, replace the folder and click the
reload icon in `chrome://extensions`. Settings are kept, and so are entries
still waiting to upload. A version cannot read the queue of a later one,
which keeps it in a newer version of its database (this one, the fourth,
adds the bodies it keeps as blobs for a server that stores them once, see
[Bodies stored once](#bodies-stored-once)), so going back to an earlier
version, for example to the extension a server of release 1.0.1 hands out,
needs the extension removed
first, which deletes whatever is still waiting: upload it, or **Save .har**,
before.

## Record a capture

1. Click the netcapture toolbar button.
2. Choose a **project**.
3. Optionally enter a **label** describing the capture.
4. Optionally choose what to **Record** (see [Settings](#settings)). The
   choice is saved at once, and is also the one in Settings.
5. With **Actions** or **Outlines** on, check the **Pages on** line: page
   activity is recorded on the site of the active tab, or on the sites
   chosen with **change** (see [Page sites](#page-sites)).
6. Click **Start recording**. Chrome shows a "started debugging this browser"
   banner on each attached tab. Dismissing the banner detaches that tab.
7. With **Actions** on, click **Mark** at a moment worth finding again, with
   a note if you like (see [Page activity](#page-activity)). With
   **Outlines** on, click **Snapshot now** to outline the page as it is, at
   once.
8. Click **Stop recording** when done. Stop answers once the tabs are
   detached; what has not been uploaded yet goes up afterwards, and the
   capture is finished on the server once it is all there. A new capture can
   be started meanwhile.

The popup shows the number of requests recorded, uploaded and waiting, and
links to the server's web UI. A line under **Streams** says whether
credentials are masked and cookies kept or redacted, as the capture being
recorded has it, and opens Settings. **Push now** uploads pending entries
immediately. **Save .har** uploads pending entries and opens the web UI, or,
when uploading is disabled, saves the locally held entries to a file.

Entries that could not be uploaded by the time recording stopped stay waiting
and still belong to that capture: they go to its project on its server,
whatever is picked or configured since. The extension tries again on its own,
30 seconds later and then twice as long after each attempt that fails, up to
15 minutes apart; **Push now** tries at once. The capture is finished on the
server once everything it recorded is there. The popup lists every capture
with something waiting, with **Save .har** to save what is waiting to a file
and **Discard** to drop it, which takes a second click. Starting the next
capture neither waits for them nor discards them. Entries left waiting by
version 1.0.0 are not uploaded, because 1.0.0 did not keep track of their
project; **Save .har** keeps them.

A capture recorded with uploading off, or with no server or secret set, stays
in this browser until the next capture starts.

A capture id has the form `<date>-<time>-<label>` in UTC, for example
`20260909-164200-checkout`. Ids sort chronologically.

## Projects

Every capture belongs to one project. Projects keep captures from different
codebases or clients apart on a shared server.

- The project list in the popup combines the projects this browser has used
  with the projects that exist on the server.
- To create a project, select **New project** and type a name. No server-side
  setup is required: a project exists once a capture has been recorded in it,
  and disappears when its last capture is deleted.
- Names may contain letters, digits, `.`, `_` and `-`, up to 120 characters.
  Any run of other characters is replaced with a single `-`, leading and
  trailing dashes are removed, and an empty result, or one made only of dots,
  becomes `default`.
- The project is fixed when recording starts and cannot be changed during a
  capture.

## Settings

| Setting | Default | Description |
|---|---|---|
| Server base URL | preconfigured in a server download, otherwise empty | Address of the netcapture server, without a path. |
| Ingest secret | empty | The server's `NETCAPTURE_SECRET`. |
| Project | `default` | Project for new captures. Also selectable in the popup. |
| Upload while recording | on | When off, nothing is sent to the server. |
| Record | Network only | What captures record. **Network only** keeps every request and response, with text bodies up to 2 MB. **Light** is Network only with **Actions**: what happens on the page as well (see [Page activity](#page-activity)), which `netcapture timeline` reads with the requests ([docs/cli.md](cli.md#reading-a-capture)). **Standard** is Light with **Outlines**: what the page showed as well, which `netcapture outline` reads. **Full site** keeps every body, of every type and with no size limit, and is Standard with **Page snapshots**, **Screenshots**, **Console** (Browser messages), **Storage** and **Reload open tabs at Start**: the whole site, to study or rebuild it, which `netcapture snapshot`, the reports and `netcapture export --format wacz` or `--format bundle` read ([docs/export.md](export.md)); the popup says it stores about 50–150 MB an hour of use (design 13.2), that screenshots are not masked, and that storage often holds sign-in tokens, which are not either. Its snapshots and screenshots need uploading on and a server with the `blobs` feature, and the popup says so before Start when either is missing (see [Snapshots and screenshots](#snapshots-and-screenshots)); without them it records the rest. No setting is ever made Full site but by choosing it: Network only stays the default, an upgrade keeps what was chosen, and nine settings that happen to be Full site's, chosen one by one, are named Full site. **Custom** is any other choice of the nine settings below; changing one makes the choice Custom, unless the change makes a preset's choice, and picking a preset sets them back. The popup offers the same choice, under **Record** and **Streams**, and saves it at once; an open Settings page shows it, and its **Save** writes this choice only when it was changed there. |
| Response bodies | Text only | Text only, everything (including images and binaries), or none (headers and timings only). Text is every `text/` type; JSON and JavaScript under each of their names (`application/javascript`, `application/x-javascript`, `application/ecmascript`); XML, urlencoded forms and GraphQL; newline-delimited JSON (`application/x-ndjson`); and every type with a `+json` or `+xml` suffix, such as `application/problem+json`, `application/manifest+json`, `application/atom+xml` and `image/svg+xml`. A body of no type at all, up to 64 KB, is kept when its bytes are text: UTF-8, with no NUL character. Chrome hands such a body over as base64, as it does some bodies of text, such as newline-delimited JSON; those are kept as text too, when their bytes are UTF-8. |
| Largest body to keep | 2 MB | 1 MB, 2 MB, 10 MB, 32 MB or No limit, in bytes of the decoded body (1 MB is 1,000,000 bytes). A larger body is left out and the entry is marked `_bodySkipped: "too-large"`. No limit keeps what Chrome keeps of a body, up to 32 MiB. With **Response bodies** set to everything and No limit, as for a capture of a whole site, a WebSocket frame or an event stream's message is kept up to 1 MiB (1,048,576 bytes), where otherwise up to 65,536 bytes. A request body is kept whatever the setting, up to what Chrome hands over (see [Limitations](#limitations)). A body larger than the server accepts in one upload, 4,000,000 bytes on Vercel, is left out before the entry is uploaded, and marked `_bodySkipped: "too-large-for-server"` (see [Reliability](#reliability)). |
| Actions | off | Record page activity: navigations, with the page's title, tabs opened, brought to the front and closed, dialogs and marks, as Chrome's debugger reports them, and clicks, form submits, keys, scrolls, what is typed or chosen, files and drags, each with a description of what it was on, from the page agent; on the page sites chosen at Start (see [Page activity](#page-activity)). What is typed is recorded as values, never keystrokes, a credential's masked with Mask credentials on. |
| Outlines | off | Record what the page shows, as outlines: its landmarks, headings, forms, the controls it shows with what each holds, its dialogs and status messages, and the first rows of its tables and items of its lists, once the page has settled after it loaded, after a click, a submit or Enter, a route change, a change the page made to answer what was typed, when the popup's **Snapshot now** is clicked, and at Stop; on the page sites chosen at Start (see [Page activity](#page-activity)). A credential's value is masked with Mask credentials on. |
| Page snapshots | off | Record the page as it stood, as **snapshots**: its HTML and styles after its scripts ran, with every script removed and its links made inert, and its frames, stitched together, once the page has settled after it loaded, a route change, or a click, a submit or Enter that changed what it shows, when the popup's **Snapshot now** is clicked, and at Stop; on the page sites chosen at Start (see [Snapshots and screenshots](#snapshots-and-screenshots)). The stylesheets, fonts, images and media the page loads are kept as blobs at any size, of the types **Response bodies** keeps: with Text only, stylesheets, and fonts and images not at all. Needs a server with the `blobs` feature: without one, or with uploading off, nothing is snapshotted, and the popup says so. A credential's value is masked with Mask credentials on. |
| Screenshots | off | Record what the active tab shows, as a WebP image, after each snapshot, or with Page snapshots off after each outline, at most one every 2 seconds. **Screenshots are not masked**: whatever is on screen, a credential included, is in them, which the popup says beside the switch. Needs a server with the `blobs` feature, as snapshots do. |
| Console | Off | **Browser messages** records the warnings and errors the browser itself logs in the pages on the page sites chosen at Start, as `log` events: a request that failed and is not recorded otherwise, a deprecation, an intervention, blocked mixed content, a Content-Security-Policy violation (see [Browser messages and storage](#browser-messages-and-storage)). Never what the page's scripts log with `console`, nor the errors they throw, which a page can tell are being read. A credential in a message, or in the URL it names, is masked with Mask credentials on. |
| Storage | off | Record what the pages on the page sites keep: their `localStorage` and `sessionStorage`, as they are at first and as they change, read about once a second; the schemas of their IndexedDB databases, their stores, indexes and how many records each holds, never the records; and the attributes of the cookies each request sends and each response sets, with those Chrome withheld or refused (see [Browser messages and storage](#browser-messages-and-storage)). With Mask credentials on, a value stored under a credential's name, a card number, and a value typed into a credential field are masked. **Other values, sign-in tokens among them, are recorded as they are**, which the popup says beside the switch: a capture with Storage on is as sensitive as one with cookies. |
| Reload open tabs at Start | off | Reload the tabs open when recording starts, on the page sites chosen, or with no page stream on every tab recorded, so that their first page is recorded whole, its stylesheets and images included, as a snapshot of it needs. Only a page reached by typing, a bookmark, a search or a link is reloaded; any other, as one a form submitted or the person reloaded, is loaded again at its URL, never submitted again. With Page snapshots on and this off, the popup says that the first page of each tab open is incomplete. |
| Tabs | Every tab | Record every tab, including tabs opened later (see [Limitations](#limitations)), or only the tab that is active when recording starts. |
| Only record URLs matching | empty | One pattern per line. Plain text matches as a substring; `/pattern/flags` is a regular expression. Empty records everything. |
| Never record URLs matching | empty | Same pattern syntax. Takes precedence over the include list. |
| Mask credentials | on | Replaces the passwords, one-time codes, card numbers, card security codes and PINs that a person types with `[masked:<reason>]`, in request URLs, headers and bodies and in the WebSocket frames pages send, before anything is stored (see [Credential masking](#credential-masking)). On also in a profile that has never set it. |
| Never describe elements matching | empty | CSS selectors, one per line. With Actions on, an action on an element that matches one, or is inside one, is recorded with its target only as `{"ignored": true}`: nothing of what the element says or where it is. Its text is in no other element's description either, as the name it labels or the table row or list item it shares with another, and in a frame inside it, of whatever origin, every action is recorded this way. For parts of a page that show what should not be in a capture, such as an account number. Each selector is tested on its own: one the page cannot read is left out, and none can stop another from matching. At most 100: each is tested at every action, and Settings saves no more, saying so. |
| Redact cookies and auth headers | off | Replaces the values of `Cookie`, `Set-Cookie`, `Authorization`, `Proxy-Authorization`, `X-Api-Key`, `X-Auth-Token` and `X-CSRF-Token` headers with `[redacted]`. The `x-netcapture-secret` header is redacted whether this is on or off (see [What is never recorded](#what-is-never-recorded)). |

Changes apply to the next capture. A running capture keeps the settings it
started with, including after a service worker restart; the popup shows them,
disabled, while it records. The exception is the
ingest secret, which a restarted worker reads again, so that a replaced secret
takes effect.

Settings saved by release 1.0, which knew only the two body settings, are read
once as the record they make: Network only when they are its values, Custom
otherwise. A choice saved as Custom by an earlier version whose settings are
Light's, Actions switched on over Network only, reads as Light, and one with
Standard's, Outlines switched on over Light, as Standard. The two
settings of 1.0 are kept as well, and follow every change, for going back to
1.0: the largest body there is the one chosen, but at most 2,000,000 bytes,
which servers of 1.0 accept in one upload, and never no limit, which 1.0 would
read as 0 and keep no body at all.

## The policy

When recording starts, the extension pins what the capture records, its
**policy**, and keeps it with the capture: the settings above, resolved, and
what the server offered. A capture resumed after a service worker restart
keeps it, and Settings changed meanwhile do not change it. A reader of the
capture can tell from it what was not recorded, as opposed to what did not
happen: `netcapture index` prints it as one line, and `netcapture list` its
preset.

It is sent with the capture's `start` to a server that offers the
[`policy` feature](protocol.md#policy), which keeps it with the capture's
metadata. A server without the feature, such as one of release 1.0, is not
sent it. It is also in `log._capture.policy` of a HAR saved with
**Save .har**. The extension asks the server what it offers while it attaches
the tabs, and pins the policy once the server has answered, or failed to.
Nothing of the capture, its start included, is uploaded before the server
has answered (see [Reliability](#reliability)).

```json
{
  "v": 1,
  "preset": "network",
  "bodies": "text", "maxBodyBytes": 2000000, "bodyCeiling": 2000000,
  "maxPostBytes": 1000000, "wsFrameBytes": 65536,
  "actions": false, "outlines": false, "snapshots": false, "screenshots": false,
  "console": "off", "storage": "off", "reloadAtStart": false,
  "maskCredentials": true, "maskRules": 1, "redactSecrets": false,
  "scope": "all-tabs", "include": [], "exclude": ["/analytics/"],
  "server": {"policy": true, "events": false, "blobs": false, "maxChunkBytes": 20000000},
  "extension": "1.0.1", "chrome": 141
}
```

| Member | Meaning |
|---|---|
| `v` | The shape of the policy, `1` |
| `preset` | `network` (Network only), `light`, `standard`, `full` (Full site), or `custom` for switches that match no preset |
| `bodies` | Which response bodies were kept: `text`, `all` or `none` |
| `maxBodyBytes` | The largest body chosen, in bytes, or `null` for no limit |
| `bodyCeiling` | The largest body kept: `maxBodyBytes`, but at most Chrome's 33,554,432 bytes (32 MiB), the most it keeps of one response body |
| `maxPostBytes` | The largest request body Chrome hands over with its request, 1,000,000 bytes, as releases 1.0 had it. It is no limit on what is kept: Chrome hands a larger one over once the request is done, up to just under 32 MiB, and a form submission's whatever its size (see [Limitations](#limitations)) |
| `wsFrameBytes` | The most kept of a WebSocket frame or an event stream's message: 1,048,576 bytes with every body kept with no limit, and otherwise 65,536 |
| `actions` | Whether what happened on the page was recorded (**Actions**; see [Page activity](#page-activity)) |
| `outlines` | Whether outlines of what the page showed were recorded (**Outlines**; see [Page activity](#page-activity)) |
| `snapshots`, `screenshots` | Whether snapshots and screenshots of the page were recorded (**Page snapshots**, **Screenshots**; see [Snapshots and screenshots](#snapshots-and-screenshots)): `false` with `off` saying `"server"` when the server did not offer the `blobs` feature at Start, or uploading was off |
| `reloadAtStart` | Whether the tabs open at Start were reloaded (**Reload open tabs at Start**) |
| `console` | Whether the browser's messages were recorded (**Console**): `"browser"`, or `"off"` |
| `storage` | Whether storage, database schemas and cookie attributes were recorded (**Storage**): `"changes"`, or `"off"` |
| `pages` | The sites page activity was recorded on (see [Page sites](#page-sites)), or `"all"`. Present only when page activity was |
| `pageIgnore` | How many selectors of **Never describe elements matching** were applied, at most 100, not the selectors. Present only when page activity was recorded |
| `off` | What was chosen but not recorded, and why: `"extension"` when this version does not record it, as for a preset of a later version saved in Settings; `"server"` for snapshots and screenshots the server could not store, having no `blobs` feature, or none with uploading off |
| `maskCredentials` | **Mask credentials** (see [Credential masking](#credential-masking)). `false` also for a capture begun by release 1.0.1 and resumed after the update, which masks from then on: what it recorded before was not masked |
| `maskRules` | The version of the masking rules, present when `maskCredentials` is `true`. With it, an entry without `_masked` is one in which those rules found nothing to mask |
| `redactSecrets`, `scope`, `include`, `exclude` | **Redact cookies and auth headers**, **Tabs**, and the two URL filters |
| `clipped` | How many patterns or sites of each list (`include`, `exclude`, `pages`) were left out of the policy to keep it within the 4,096 bytes a server keeps, the longest list first: present only when some were. The capture applies the whole lists all the same, also after a service worker restart |
| `server` | What the server offered when recording started: its `policy`, `events` and `blobs` features and its request limit. `"unknown"` when it did not answer, `null` with uploads off |
| `extension`, `chrome` | The versions that recorded |

## What is recorded

| | |
|---|---|
| Requests | XHR, fetch, documents, subresources, redirects (one entry per hop), and WebSocket connections and `EventSource` streams with their frames and messages, as they happen (see [Live channels](#live-channels)) |
| Targets | All tabs, including out-of-process iframes, popups and workers |
| Headers | The values sent on the wire, taken from the `Network.*ExtraInfo` events, including cookies |
| Bodies | Response bodies and request POST data, subject to the settings above. A response that revalidated a cached one is recorded as the `304` the server sent, which Chrome reports as a `200`, with the body Chrome kept and its type in `content.mimeType`: a `304` has no `Content-Type` (see [Reading entries](cli.md#reading-entries)) |
| Timings | DNS, connect, TLS, send, wait and receive |
| Pages | One HAR page for each document a tab loads, from when the document was requested, titled with the document's title as the tab shows it once the page's head has been read (at `DOMContentLoaded`), or with its URL when it has none, which Chrome then titles it with, as it shows URLs. Masked like a URL (see [Credential masking](#credential-masking)) and clipped to 300 characters. A document's title is taken only when the URL filters let its URL through, as they let its request through: a document **Only record URLs matching** leaves out is titled with its URL, and one **Never record URLs matching** leaves out has an empty title, nothing of it recorded, its requests that the filters let through still filed under its page. A tab open when recording starts, on a URL the filters let through, gets a page at once, marked `_baseline: true`, from the moment it was attached and titled as the tab showed it then: what the page loaded before is not in the capture, and its requests from then on are filed under it |

Entries follow HAR 1.2 with additional fields, including:

| Field | Description |
|---|---|
| `_resourceType` | Chrome's resource type (`XHR`, `Fetch`, `Document`, `WebSocket`, ...) |
| `_requestId` | Chrome's id for the request. The hops of a redirect share it, and `_redirect` marks every hop but the last. The entries of a WebSocket have the id of its socket |
| `_loaderId` | Chrome's id for the document load the request belongs to. A document's request and the requests its page makes share it, and a document's own `_requestId` is the same id, which joins a navigation to its document. Absent for requests that belong to no document load, such as a worker's |
| `_tabId` | Id of the tab that made the request |
| `_target` | `{type, url}` of the out-of-process iframe or the worker that made the request: `type` is the target's kind as Chrome reports it, such as `iframe`, `worker`, `shared_worker` or `service_worker`, and `url` is the frame's or the worker script's URL when the request started. Absent for requests of the tab's own page, including those of frames Chrome runs in the page's process |
| `_prerender` | `true` on a request made by a page Chrome was prerendering for speculation rules, or by a worker or an out-of-process frame of that page, before the page was shown. Such a page opens no page of the capture while it is prerendering, and its requests are filed under the page shown at the time. Chrome does not prerender in a tab being recorded (see [Limitations](#limitations)), so this appears only where a Chrome version does |
| `_operation` | The operation a GraphQL or JSON-RPC request performs, since such APIs send every operation to one URL. `graphql:<name>`: the request's `operationName`, else the name of the operation in its query, else `#` and the first 8 characters of its persisted-query hash, else `anonymous`. `jsonrpc:<method>` for a JSON-RPC 2.0 request. A batch lists its first three names and counts the rest, as in `graphql:A,B,C(+2)`. Read from the request body (any JSON body, and `application/graphql`), or from the query string for GraphQL over GET; bodies over 1,000,000 characters are not read. Names are clipped to 100 characters |
| `_methodOverride` | The method a request asks the server to apply instead of its own, upper-cased, such as `PATCH` or `DELETE` for a form that can only POST: from an `X-HTTP-Method-Override` header, else from a `_method` field of a urlencoded or multipart form body. Absent when it names the method the request was sent with |
| `_initiator` | What triggered the request, as reported by Chrome |
| `_fromCache` | The response was served from cache |
| `_error` | Failure reason for requests that did not complete |
| `_segment` | The place of an entry among those of a [live channel](#live-channels): `0` for its handshake entry, then `1`, `2`, ... for its segments |
| `_webSocketMessages` | A segment's frames, sent and received on a WebSocket since the segment before, as `{type, time, opcode, data}`. `time` is in seconds since the epoch, as in DevTools HAR exports. A frame larger than 65,536 bytes (1,048,576 with every body kept with no limit, as the policy's `wsFrameBytes` says) is clipped to them and marked `_truncated: true`, with `_bytes` its length before: the bytes of its text in UTF-8, cut between characters, or for a binary frame (`opcode` 2, whose `data` is base64) the bytes it decodes to, cut at whole bytes, so that it still decodes |
| `_webSocketMessagesDropped` | Number of frames left out of `_webSocketMessages` because the entry was too large to upload |
| `_eventSourceMessages` | A segment's messages of an `EventSource` stream since the segment before, as `{time, eventName, eventId, data}`, `time` in seconds since the epoch. A message larger than the policy's `wsFrameBytes` is clipped as a text frame is, and marked `_truncated` and `_bytes` |
| `_eventSourceMessagesDropped` | Number of messages left out of `_eventSourceMessages` because the entry was too large to upload |
| `_masked` | Where [credential masking](#credential-masking) replaced a value in the entry, and why: `[{at, reason}]`, at most 50 items. Absent when nothing was masked |
| `response.content._bodyUnavailable` | Chrome had already discarded the response body |
| `response.content._bodySkipped` | The body was not kept: `too-large` (over Largest body to keep, or refused with the entry by the server as too large), `too-large-for-server` (larger than the server accepts in one upload, which the extension knew before sending it, or, as a blob, refused by the server as too large), `binary` (a type that is not text, under Text only), `blob-rejected` (refused by the server as a blob), `queue-full` (the blobs waiting in this browser were at their limit) or `write-failed` (this browser could not write its blob to the extension's storage, even after trying again: the request is kept without it); see [Bodies stored once](#bodies-stored-once) |
| `response.content._blob`, `request.postData._blob` | The body is stored once in the project, as a blob: `{digest, bytes}`, its SHA-256 and its length, in place of its `text`, which reads of the server put back (see [Bodies stored once](#bodies-stored-once)) |
| `request.postData._encoding` | `base64` when the request body is binary (not valid UTF-8): `text` then holds its bytes in base64, as `response.content.encoding` marks a binary response body. So is a `text/plain` or multipart form that a page in a legacy charset such as windows-1252 submits with letters outside ASCII, whose text Chrome hands over without those bytes; a urlencoded form percent-encodes them, and stays text. A text body has no `_encoding` |
| `request.cookies`, `response.cookies` | The cookies the request sent and the response set, `{name, value}` and the attributes a `Set-Cookie` line gives (`path`, `domain`, `expires`, `httpOnly`, `secure`). With **Storage** on, those a request sent gain their attributes as Chrome holds them, `expires` as an ISO date and none for a session cookie, with `sameSite` and `partitionKey`; those a response set gain `sameSite`, `partitionKey` when the line is `Partitioned`, and `_blocked`, Chrome's reasons for refusing to store it, such as `["SameSiteNoneInsecure"]`. Values follow **Redact cookies and auth headers** as the headers do: with it on, the cookies keep their names and attributes, their values `[redacted]` |
| `request._blockedCookies` | With **Storage** on: the cookies Chrome withheld from the request, each with its attributes and `_blocked`, Chrome's reasons (`["NotOnPath"]`, `["SameSiteStrict"]`), and never its value, which was not sent. At most 50 |
| `request.postData._bodySkipped` | The request body was not kept because the entry was too large to upload: `too-large-for-server` when the extension knew the server's limit before sending it, `too-large` when the server refused it; or, kept as a blob, `blob-rejected`, `too-large-for-server`, `queue-full` or `write-failed`, as for a response body |

### Live channels

A WebSocket, and the stream of a page's `EventSource` (server-sent events),
is recorded as it happens, rather than as one entry when it ends:

- **The handshake entry** (`_segment: 0`) is filed when the handshake
  completes, with the request and response headers Chrome reports for it:
  status `101`, the `Sec-WebSocket-*` headers, and the cookies, which
  **Redact cookies and auth headers** covers as it covers any request's. Its
  `time` is the handshake's.
- **Segments** (`_segment: 1, 2, ...`) follow, each with the frames since
  the one before, in `_webSocketMessages`. A segment repeats the URL, method
  and status, without headers, and lasts from where the one before ended,
  the handshake for the first, to its last frame. A segment is filed 10
  seconds after its first frame, or once it holds 500 frames or 256 KB of
  them, whichever comes first, and the last when the socket closes or at
  **Stop recording**, with no frames if none came since, to say when the
  socket ended.
- An `EventSource`'s request is its handshake entry, filed once its response
  has come, with the headers on the wire and without a body; its messages,
  as Chrome reports them, go in its segments, in `_eventSourceMessages`.
  Its last segment is filed when the stream ends: when the server ends it,
  or with the `_error` Chrome gives (`net::ERR_ABORTED`) when the page
  closes it. An `EventSource` whose response is not `200` is an entry as any
  request's.
- A socket that fails before its handshake completes, as one refused or to a
  name that does not resolve, is one entry of status `0`, with the errors
  Chrome reported as frames and the last in `_error`: Chrome's words, up to
  the first value its message quotes, which can be the server's response
  headers as they were sent, and which the frame keeps. One still in its
  handshake at **Stop recording** has the `_error` `still in flight when the
  recording stopped`.

A channel open for an hour is therefore uploaded as it goes, never as one
entry too large for the server. Read whole, its entries are joined by
`_requestId` (and `_tabId`), in the order of `_segment`, as the CLI's shared
reader joins them (see [Reading entries](cli.md#reading-entries)).

### Bodies stored once

A server whose operator lists the [`blobs`
feature](protocol.md#blobs) stores large bodies once per project, by
their SHA-256: a script that every page of a site loads is then stored
once however many captures of the project load it. A capture that keeps
every body with no limit (**Response bodies** All, **Largest body to
keep** No limit, the bodies of a whole site), and whose server offered the
feature when recording started (its policy's `server.blobs`), keeps each
response body and request body of 64 KiB or more, in UTF-8 or, for a
binary body, decoded, as a blob. A capture that records snapshots also keeps each stylesheet,
font, image and media body as a blob, at any size, so that its snapshots
name them by their digests, and its snapshots and screenshots are blobs
themselves (see [Snapshots and screenshots](#snapshots-and-screenshots)).
Every other record, Network only, Light and Standard among them, keeps its
bodies in its entries on such a server too, as on any other: what it
stores, and the storage operations it costs the server, do not change when
the operator lists the feature.

- **In the entry**, such a body is a reference: `content` (or `postData`)
  keeps its members but `text`, and gains `_blob: {digest, bytes}`. The
  server's HAR download, `view=entry`, and `netcapture get` and `entry`
  give the body whole, as its `text` beside the `_blob`, so that a client
  of release 1.0 reads it as it reads any body (see
  [Reads](protocol.md#reads)).
- **What is hashed** is what is kept: credentials are masked first (see
  [Credential masking](#credential-masking)). A text that is not
  well-formed Unicode, which has no UTF-8, and base64 that the server would
  not write back the same, stay inline.
- **Before a chunk goes,** the extension asks the server with `have` which
  of the blobs its entries refer to the project lacks, uploads those, at
  most 2 at a time, each checked by the server against its digest, and only
  then sends the chunk, whose reply counts the blobs it refers to (`refs`).
  A blob found on the server, from an earlier capture of the project or
  from this one, is not uploaded again. Blobs belong to a project: another
  project of the same server uploads its own. A chunk refers to at most
  64 MiB of blobs the server may lack (at least one entry's, whatever its
  size), so that what goes before it is bounded as the chunk is, and blobs
  waiting call for an upload once they come to as much. Each blob is kept
  as uploaded as soon as it is, and a run of the upload after Stop starts
  no blob upload once its time is up, leaving the rest to the next.
- **A body is left out** of its entry, as one too large is, when the server
  refuses its blob (`_bodySkipped: "blob-rejected"`) or refuses it as too
  large (`"too-large-for-server"`), and so is every later body of the
  capture with the same digest, which is neither asked about nor uploaded
  again, when its blob would not fit the
  server's request limit, less 64 KiB (`"too-large-for-server"`, decided
  when the entry is filed, since it would not fit inline either), and when
  the blobs waiting in this browser, every capture's together, would pass
  1 GiB (`"queue-full"`). Neither is left out when the capture has its
  blob already: a body that recurs, as a script every page loads, is
  referred to again at no cost, and so is one of the same bytes in another
  encoding whose own upload would be too large, as a JSON file of 3 MB
  downloaded as `application/octet-stream` after it was fetched as
  `application/json`, which in base64 passes the 4,000,000 bytes a server
  on Vercel takes, while the capture holds the blob or its server has it.
  A blob only the server has still takes its room here, its payload kept
  again for Save .har.
- **A server that stops taking blobs,** as one whose operator turned the
  feature off since recording started, or one rolled back to a release
  without it, answers a `have` as an operation it does not know, or a
  chunk without counting its references. The extension then sends the
  capture's bodies inline from that chunk on, that chunk again under its
  sequence number with its bodies inline, and files no more blobs for the
  capture; so it does when a handshake, as after a service worker restart,
  no longer lists the feature. Until the restarted worker's handshake
  answers, its bodies are filed against the request limit the policy
  pinned (`server.maxChunkBytes`).
- **A server that did not answer when recording started** is pinned as
  `"unknown"`. The capture files its large bodies as blobs all the same,
  and holds them in this browser, as it holds everything, until a
  handshake answers: then it uploads them to a server that takes blobs, and
  sends them inline to one that does not, filing no more. A body too large
  for the request limit the extension assumes meanwhile, 20,000,000 bytes,
  stays in its entry. A capture whose server did not offer the feature
  keeps its bodies in its entries throughout, as against a server of
  release 1.0.
- **In this browser**, a blob waits in the extension's queue, beside the
  entries that refer to it, until the server has it and no entry waiting
  to upload refers to it; the popup counts those waiting (**blobs
  waiting**), with their size. **Save .har** puts each body back into its
  entry, as the server's download does, its `_blob` kept beside it. A
  digest is of the bytes, so a body of text and one in base64 with the same
  bytes, as a JSON file served as `application/json` and as a download,
  refer to one blob, kept as the body that stored it gave it, the first of
  them or one that gave it back after the blob was uploaded: each is put
  back as it is encoded, by Save .har and when bodies go inline alike. A
  blob's bytes are written once, when it is first kept, apart from what
  counts the entries that refer to it, which changes without them. A body
  whose blob this browser could not write, even after trying again (see
  [Reliability](#reliability)), is left out of its entry
  (`_bodySkipped: "write-failed"`), and its request kept; the popup counts
  it.
- **What this browser keeps**: for a capture that keeps every body with no
  limit, the popup shows how much the extension keeps in this browser
  (**in this browser**, as Chrome counts the extension's storage, every
  capture's together), since with uploading off, or a server out of
  reach, all of it stays here, and the `unlimitedStorage` permission lets
  Chrome's quota refuse none of it. Past 2 GiB, whatever the capture
  records, the popup warns that Save .har may fail to save so much, and
  that uploading to the server does not.

## What is never recorded

Whatever the settings say:

- **The netcapture secret header.** The value of the `x-netcapture-secret`
  header, in requests and responses and in any letter case, is replaced with
  `[redacted]`, as is that of any header whose name contains
  `x-netcapture-secret`. netcapture's clients send a server's secret in this
  header, and so does any page that talks to a netcapture server, such as the
  server's own web UI, with every request. The secret grants every capture on
  that server.
- **The netcapture server itself.** Nothing on the origin of the **Server base
  URL** is recorded. A tab showing it is not attached, as a `chrome://` page
  is not, and is not listed as refused. A recorded tab that goes there is let
  go, and recorded again from the next page it loads elsewhere, whose first
  requests can be missed, as a new tab's can (see
  [Limitations](#limitations)). A frame of the server in another page is left
  out with everything it loads, and so is any request a page makes to the
  server. The server's web UI sends the secret with every request, and the
  application's secret page returns it in a response body, which redaction
  cannot reach. The origin is the scheme, host and port: the same server
  reached under another name, such as `localhost` for `127.0.0.1`, is
  recorded, with the secret header redacted.
- **The snapshot view origin.** All of that holds too for the second origin a
  server may show snapshots from (`NETCAPTURE_VIEW_ORIGIN`), which its
  handshake names as `viewOrigin`: its pages are what earlier captures
  recorded. The extension keeps what the last handshake said, which the popup
  asks for as it opens, so that the origin is known before Start attaches
  anything; with no word from the server in the last 10 minutes, Start waits
  for its handshake first, for 3 seconds at most. One named for the first time
  by a later handshake is added then: a tab showing it is let go, a request
  under way there is not kept, and what was queued from it is taken back,
  before anything is uploaded when that handshake is the capture's first.
- **The extension's own requests.** Uploads, the capabilities handshake and
  the project list go to the server's origin, from the extension's service
  worker, which is never attached.
- **What a page's scripts log, and what they throw.** The debugger reports
  them through its Runtime domain, which pages can tell is enabled. The
  extension never enables it: **Console** records what the browser itself
  logs.
- **What databases and caches hold.** **Storage** records a database's
  schema, never its records, and nothing of Cache Storage or of the page's
  service workers.

## Page activity

With **Actions** on, a capture also records what happens on the page, as
**events**: from the debugger connection the extension holds for the network,
without any script in the page, and from the [page agent](#the-page-agent), a
script the extension runs in the pages it records, which the pages cannot
see. With **Outlines** on, the page agent also records what the page showed,
as outlines. With **Console** and **Storage** on, it records what the page
leaves behind it, the browser's messages and its storage ([Browser messages
and storage](#browser-messages-and-storage)). [docs/events.md](events.md)
describes each kind.

- **Navigations**: the page each tab showed when recording started, every
  document loaded, route changes of single-page apps, pages restored from the
  back/forward cache. Each has the page's title, Chrome's navigation type,
  what the page did to ask for it (a link, a form, a script), and the request
  that loaded its document.
- **Tabs** opened, brought to the front and closed, of the tabs recorded and
  the tabs they open.
- **Dialogs** (`alert()`, `confirm()`, `prompt()`, leaving a page), with how
  they were answered. A prompt's answer is masked when the prompt asks for a
  credential.
- **Actions** a person takes: clicks, form submits, keys such as Enter, Tab,
  Escape and shortcuts with Ctrl or Meta, where scrollers came to rest, what
  they typed or chose in each field, the files they picked or dropped, and
  what they dragged where, each with a description of what it was on: its
  role and name, as a screen reader would give them, its form, the
  landmarks and the table row it is in, and where it is on the page.
- **Value links**: which value a person entered then went out in which
  request, and where in it: a JSON path, a form or multipart field, a
  query field, a path segment, a WebSocket frame
  ([Value links](#value-links)).
- **Marks**: while recording, the popup shows **Mark** and a box for a note.
  A mark records that moment, so that it can be found in the capture, and
  the tab the popup was opened over when the capture records that tab.
- **Outlines**, with **Outlines** on: what a frame showed a person, as the
  structure a reader of the page would name, its landmarks and headings,
  its forms, the controls it shows with what each holds, its dialogs and
  live regions with their text, and the first rows of its tables and items
  of its lists, taken once the page has settled after it loaded, after a
  click, a submit or Enter, a route change, a value committed that the page
  answered, and at Stop. While recording, the popup's **Snapshot now** takes
  them in the tab it was opened over at once, and says so when the capture
  does not record that tab or its page is not on the page sites. A frame
  inside the page is outlined once a person has acted in it. `netcapture
  outline` prints them ([docs/events.md](events.md#outline)).
- **Snapshots**, with **Page snapshots** on: the page as it stood, its HTML
  and styles with every script removed, and its frames, stitched together;
  and **screenshots**, with **Screenshots** on, of the active tab
  ([Snapshots and screenshots](#snapshots-and-screenshots)).
- **The browser's messages**, with **Console** set to **Browser messages**,
  and **storage**, with **Storage** on: what the page keeps in Web Storage,
  the schemas of its databases, and the attributes of its cookies
  ([Browser messages and storage](#browser-messages-and-storage)).
- **The recording itself**: a `session` event when it starts and whenever it
  resumes, carrying the [policy](#the-policy), and a `gap` event for what was
  not recorded, as while the service worker restarted.

What is typed is recorded as the value a field came to hold, never as
keystrokes, and with [Mask credentials](#credential-masking) on, as it is by
default, the value of a credential is masked: a password, a one-time code, a
card number and its security code, a PIN, a security answer. The popup counts
the events recorded.

### Page sites

Page activity is recorded only in tabs whose top-level page is on the sites
chosen when recording starts. The network is recorded as **Tabs** and the
URL filters say, whatever the sites.

- **The Pages line.** With a page stream on, Actions, Outlines, Page
  snapshots, Screenshots, Console or Storage, the popup shows **Pages
  on:** and the site of the active tab, its host without a leading `www.`,
  such as `blog.example.com`. **change** opens a box for other sites,
  separated by commas, and **All sites**. The choice is for the next capture
  only: the popup proposes the active tab's site again each time it opens. A
  tab that shows no site, such as a new tab page, proposes none, and page
  activity is then recorded nowhere until a site is chosen. While recording,
  the line shows the sites the capture started with.
- **Matching.** A site takes in the names under it: `example.com` is
  `example.com`, `www.example.com` and `shop.example.com`, and not
  `notexample.com`. The scheme and the port do not count.
- **What is left out.** In a tab whose page is on another site, nothing of
  the page is recorded: no navigation, dialog or tab event, and a Mark over
  it records only the moment and the note. Every frame of a page on the
  sites is recorded, frames of other sites, such as a payment form,
  included.
- **The policy** pins the sites, as `pages`, and a resumed capture keeps
  them.

**Where they go.** Events are queued with the requests and uploaded with them
to a server that offers the [`events` feature](protocol.md#events), which
keeps them with the capture: `netcapture events` reads them. A server without
it, such as one of release 1.0, is sent no events: they stay in this browser
and the popup says so, before Start too, from what the server last said it
offers. Once the capture's requests are all uploaded, its events are listed
among the captures waiting, with **Save .har**, which saves them as the HAR's
`log._events`, and **Discard**, and the next capture's Start discards them, as
it does a capture recorded with uploading off. Such a HAR holds the page
activity and only the requests still waiting to upload: the others are on
the server, which `netcapture get` downloads. Should a server that offers
the feature take a chunk without counting its events, as one rolled back to
an earlier version does, the extension keeps those events, records a gap,
sends that server no more events for the capture, and says so in the popup.
A reply that cannot be read, as when the connection drops while it arrives,
says neither: the chunk is sent again, as one with no answer is. Whether the
server keeps events is what its latest answer to the handshake says, also
when that differs from what it offered at Start: a server that did not
answer at Start, or lists the feature only later, is taken at its word, and
one that stops listing it after it kept some of the capture's events, as when
its operator turns the feature off, is sent no more, with a gap to say so.

### The page agent

The agent is a content script: the files `mask.js`, `page/describe.js`,
`page/outline.js`, `page/snapshot.js`, `page/storage.js` and `page/agent.js`, which Chrome runs in an isolated world
of the extension's own, in every frame, so that the page's scripts cannot see
it, call it or change what it reads, and it cannot change the page.

- **Registered while recording.** With Actions, Outlines, Page snapshots, Screenshots or Storage on, Start
  registers it for every frame of every page, cross-origin, `about:blank`
  and `srcdoc` frames included, but the netcapture server's, and injects it
  into the tabs it attaches, which loaded their pages before. Stop
  unregisters it. Chrome lets any content script of an extension read the
  extension's local storage, where the ingest secret is, unless told
  otherwise, so every start of the service worker closes it to them first
  (`chrome.storage.local.setAccessLevel`); on a Chrome that cannot, the
  agent is not run, and a `gap` with the reason `agent-unavailable` says
  that clicks, submits, keys, scrolls, inputs, files and drags, and
  outlines, are not recorded.
- **Dormant until armed.** Loaded, a page's top frame listens only for the
  extension, and asks to be armed. A frame inside a page, in every tab and on
  every site while a capture records, since it cannot tell where it is, also
  listens for a first click, key press or focus: on it, it describes that
  first action, with the text of what it was on, keeps it in memory, and
  asks to be armed, sending the extension its URL, its place among the
  page's frames and its parent's origin. The extension
  arms it only in a tab it records, whose page is on the
  [page sites](#page-sites), in a frame that is not the netcapture server's and that
  **Never record URLs matching** does not leave out, by its URL or, for an
  `about:blank`, `srcdoc`, `data:` or `blob:` frame, which shows what the
  frame that made it wrote, by its origin, or its parent's when its own is
  opaque: a pattern that matches an excluded frame's origin, such as its host,
  keeps such frames out with it. Anywhere else it stays dormant: a frame
  that asked drops what it kept, and then has no listener on the page either.
  Before it arms a frame inside the page, with **Never
  describe elements matching** set, the extension asks every frame of the tab
  which of its own frames are inside an element never described, since a frame
  cannot look past a parent of another origin; a frame inside one, or one
  whose frames above do not answer within 1.5 seconds, describes nothing. A
  tab let go, as when its debugging banner is dismissed or it goes to the
  netcapture server, or whose page leaves the sites, has its agents disarmed.
  A page loaded at a view **Never record URLs matching** leaves out, as a
  single-page app's sign-in view may be, has its agents asked again when it
  moves on within its document to a view that is recorded, and its top
  frame's agent, turned away at the load, is armed there.
- **Listening.** Armed, it listens on the page's window, before the page's own
  listeners, and without ever stopping or changing an event. A form's
  submit, a scroller's scrollend and a field's change inside a shadow root
  stop at the root, so it also listens on each shadow root, open or closed,
  that a person clicks, focuses, presses a key or turns the mouse wheel in,
  for the events of that root's own elements. An event a
  page's script made rather than a person is not recorded, a value it set
  among them, but for a scroll, which Chrome reports alike whoever made it
  ([Limitations](#limitations)).
- **What is typed.** A field records an `input` start at its first input,
  and commits the value it holds when it loses the focus, when its value
  changes, when it has not been typed into for a second, and before any
  other action in the page, which then comes after it, a key pressed in the
  field too, but for one that moves within it (the arrows, Home, End, Page
  Up and Down). Split boxes, as of a
  one-time code or a card number, are one field, committed once, when the
  focus leaves them. The agent classifies each field before its value
  leaves the page: with Mask credentials on, a credential's value is sent
  as `{"masked": "<reason>"}` ([docs/events.md](events.md#what-is-masked)
  says which fields are credentials).
- **Live values.** While a field is edited, the agent also sends the service
  worker the value it holds: a credential's at each input, before the
  page's own listeners can send it, as a one-time code that submits itself
  on its last digit does, also from the input that makes a field one by
  what it holds, as the last digit of a card number typed into boxes that
  say nothing does; another's at most every 250 milliseconds, and before
  each action. A paste into a credential field, or text dropped on
  one, goes at once, as it is and without its spaces and dashes, since a
  page may take it itself and spread it over split boxes by script; the
  field and its form are read again once the page's listeners have run. On each
  submit, and each click or Enter in a form, it sends the values of the
  form's credential fields too, which a password manager may have filled in
  with events of its own, and outside a form, on a click on a button or a
  link, those of the page's password fields and of the fields whose
  `autocomplete` says one-time code or card. The service worker keeps them
  in memory only, never in an event, never stored, and lost with the
  worker: it masks with them the requests that send them, whatever their
  names (see [Credential masking](#credential-masking)), and compares them
  with what requests send ([Value links](#value-links)). Each input names
  its field by the id these values carry, which names nothing in the
  page. It keeps those of every frame armed in a tab it records, also
  once the page has moved on within its document to a view the exclude
  filter leaves out, as it may the moment it sends a code: a value only
  adds masking. What the page sends can reach the service worker first,
  since the debugger reports it on a channel of its own: before it masks
  a request, a frame the page sent, a WebSocket's URL, a navigation or a
  tab opened, it asks every armed agent to sync, and each answers on its
  port after every value it sent before, and a credential's still
  waiting, without reading any other. It asks the agents of every tab, not
  only the one that sent it: a value typed in one tab masks them all, and
  a page can hand a code typed in a popup to its opener. It waits first
  for the agents on their way to being armed, which hold what they record
  until they are: a frame's at its first action, and after a worker
  restart those of the tabs the resumed capture takes over. What it masks
  waits for that in memory, at most a second for those on their way and a
  second for the answers, as from an agent whose page keeps its thread
  busy.
- **Sending.** Each action goes to the service worker over a port: clicks,
  submits, keys, commits, files and drags at once, scrolls and the start of
  an input within 250 milliseconds, and those first when both wait, so that
  the order holds. A scroller that comes to rest again
  within a second of its last scroll sent sends where it rests once the second
  is up, or sooner, before the next action. When the page goes away or out of
  sight, whatever waits is sent at once. The service worker checks every
  member it is sent, so that a page cannot put anything else into a capture,
  and records at most 20 actions a second for a tab, after a burst of 100,
  with a gap for those over. Each action carries its document's URL when it
  happened, and is recorded with it, and not at all when that URL is one
  **Never record URLs matching** leaves out, as after a route change in a
  frame, or in a page while the service worker was restarting. While the
  service worker cannot be reached, as while it restarts, the agent holds up
  to 200 actions and sends them once it is back, reconnecting after half a
  second, then 1, 2 and every 5 seconds; what it could not hold is a gap. A
  page shown again from the back/forward cache opens another port at once:
  Chrome closed the one it held as the page went in, without telling it.
- **Worker restarts and extension reloads.** After a service worker restart
  the agents carry on and reconnect, asked to at once by the resumed
  capture, which registers the script again and injects it into the tabs
  it takes over, where an agent that is still alive keeps its place. An
  agent that says hello while its tab is still being attached, at Start or
  after a restart, is answered once the attach is done, waiting at most 5
  seconds, so that it keeps what it held. An extension reload or update
  cuts every agent off from the extension: each takes itself apart at its
  next event, and the resumed capture injects new ones.
- **Outlines.** With Outlines on, an armed agent takes outlines of its frame
  (`page/outline.js`): a top frame once its document has loaded, or come
  back from the back/forward cache, or at once when it was open when
  recording started, and after a route change, which the service worker
  hears from the debugger and tells it of; every armed frame after a click
  with the main button, a submit, Enter, after a value committed when the
  page changes something else in the document within 1.5 seconds, as a
  filter that narrows a list does, and no action came since, when the
  popup's Snapshot now asks, and at Stop. After a trigger it waits for the
  page to settle, watching the document's changes (a `MutationObserver`,
  only then): half a second without one, or 3 seconds at most, as a page
  that animates never settles; a trigger meanwhile takes the place of the
  one before. It then waits for the page to be idle (`requestIdleCallback`,
  a second at most), and takes at most one a second, twice as long after an
  outline that reached a budget, up to 30 seconds; a trigger meanwhile takes
  the place of the one waiting too. A trigger whose place another took is
  recorded as an outline `skipped: "rate"`, with no nodes, naming what it
  followed: the outline after the other shows the page after both. An
  outline names the action it followed by the name the agent gave the action
  when it sent it, which the service worker turns into the action's event
  id. The service worker records an outline the same as its frame's last as
  `{same}`, and at most 1,000 a capture, counted on after a worker restart,
  and then says one of a frame was skipped at most once a minute. With
  Outlines and without Actions, the agent records no action, and takes only
  the load, route, Snapshot now and Stop outlines; it still notes the
  password fields a person focuses and hands the worker the values typed
  into credential fields, in memory only, which mask the outlines and
  requests that hold them, and nothing else of what is typed.
- **Stop** asks the armed agents for the actions they still hold, the field
  being edited committed, and with Outlines on for an outline of each frame
  as it is then, waits at most half a second for them, 1.5 seconds with
  Outlines on, records them, and disarms every agent.

The agent never records a key that types a character, mouse movement, hover,
selection or the clipboard, nor the path or the contents of a file. A
descriptor never takes a field's value, a select's choice or an editable
region's text, as a name, a label or the list item or row it is in, also
when the element acted on is inside the region, as a link or a mention chip
in an editor is: what a field holds is in its `input` events only.

#### What the agent costs

The agent works inside the page's own event dispatch, on its main thread, so
its listeners are kept short: a descriptor's walk up the page, and its read of
an element's text, stop after a fixed number of elements, and nothing waits on
the network or the service worker. The `agent-cost` browser test
([test/e2e/README.md](../test/e2e/README.md)) measures each listener, as the
time it takes from the event to its return, on two pages of the fixture
site: a server-rendered table of 500 posts (10,026 elements) and a
client-rendered app of 2,000 cards with shadow DOM (22,010 elements), over
150 clicks, 75 keys, about 180 scrolls and 50 characters typed into a search
field on each. On an Apple A18 Pro with Chrome 155 on macOS, over two runs
on 2026-10-25, the ranges of the two:

| Listener | What it does | Table: mean, 95th percentile, largest | App: mean, 95th percentile, largest |
|---|---|---|---|
| `pointerdown` | Finds and describes the target; commits the field being edited | 0.23 to 0.25 ms, 0.4 ms, 2.6 ms | 0.17 to 0.19 ms, 0.3 ms, 1.8 ms |
| `keydown` | Describes the focused element, for the keys it records | 0.08 to 0.09 ms, 0.3 ms, 0.7 ms | 0.06 to 0.08 ms, 0.2 ms, 1.5 ms |
| `click` | Sends the click, with what `pointerdown` found; reads the credentials a password manager may have filled in | 0.15 to 0.16 ms, 0.3 ms, 0.6 ms | 0.08 ms, 0.2 ms, 0.7 ms |
| `scrollend` | Describes the scroller, at most once a second | 0.02 ms, 0.1 ms, 0.2 ms | 0.02 to 0.03 ms, 0.1 ms, 1.7 ms |
| `wheel` | Finds the shadow roots under the pointer, to listen on them | 0.02 to 0.03 ms, 0.1 ms, 0.1 ms | 0.04 ms, 0.1 ms, 0.4 ms |
| `input` | Begins the field's input, and queues its live value, or sends it at once when the field, or what it holds, makes it a credential's | 0.03 to 0.04 ms, 0.2 ms, 0.5 ms | 0.03 ms, 0.2 to 0.3 ms, 0.4 to 0.5 ms |
| `change` | Commits a field, describing it (2 to 4 calls a run) | 0.10 to 0.20 ms, 0.3 ms, 0.3 ms | 0.20 ms, 0.3 ms, 0.3 ms |
| `focusin` | Finds the shadow roots of the element focused, to listen on them, notes its password fields, and finds the split boxes the field is one of | 0.01 ms, 0.1 ms, 0.3 ms | 0.01 ms, 0.1 ms, 0.2 ms |
| `focusout`, `pointerup` | Commit a field left; find a pointer drag | 0.00 ms, 0.0 ms, 0.1 ms | 0.00 ms, 0.0 ms, 0.1 ms |

Before the agent recorded inputs, a `click` on the table took 0.06 ms: since
then a click on a button outside a form reads through the page's inputs, of
which the table has 500, for the fields a password manager fills.

With the page's main thread slowed four times, as Chrome's developer tools
emulate a slower machine, `pointerdown` took 0.54 to 0.65 ms on average, at
most 2.7 ms, `click` 0.21 to 0.74 ms, at most 1.5 ms, and no other call more
than 4.7 ms (a `focusin` on the app). That is an estimate for mid-range
hardware, not a measurement of it: the listeners are still to be measured on
a mid-range Windows machine, which has to be done before a release offers
the Light preset, as this version does, and has not been yet.

A descriptor alone, timed over 600 elements at once, takes 70 to 83 µs on
the table and 35 µs on the app; `pointerdown` takes longer because reading
an element's box makes Chrome apply the hover styles the pointer has just
changed. Chrome gives a page that is not cross-origin isolated
`performance.now()` in steps of 0.1 ms, so a single call under that reads as
0, and the means are of such readings. The test fails if a listener's 95th
percentile is over 8 ms or a call over 100 ms.

#### What an outline costs

An outline is taken on the page's main thread too, in one synchronous walk,
when the page is idle: its time is what the page cannot use meanwhile. The
walk is bounded by its budgets: 20,000 elements, 2,000 nodes, about 250 KB
of nodes and 30 ms, checked every 32 elements. Past the first 50 siblings
of one role, as a list's items, and past a table's first 20 rows, the rest
are counted, not walked, so a long list or table costs little more than a
short one. The `outline-cost` browser test
([test/e2e/README.md](../test/e2e/README.md)) times `outline()` in the
agent's world, 30 calls after a first on each page, as is and with the
page's main thread slowed four times, and the outlines the agent takes while
recording after a click, as it measures them itself. On an Apple A18 Pro
with Chrome 155 on macOS, over two runs on 2026-10-26, the ranges of the two:

| Page | Elements | Outline | Alone: mean, 95th percentile, largest | Slowed 4x: mean, largest | While recording: mean, largest |
|---|---|---|---|---|---|
| A table of 3,000 rows that changes every animation frame (`/outline/storm`) | 21,017 | 46 nodes, 152 elements walked | 1.4 to 1.6 ms, 2.4 to 3.9 ms, 3.9 ms | 4.1 to 4.9 ms, 9.5 ms | 1.4 to 2.1 ms, 2.6 ms |
| A server-rendered admin table of 500 posts (`/admin/posts`) | 10,026 | 112 nodes, 421 walked | 2.3 ms, 3.5 to 4.8 ms, 6.4 ms | 4.5 to 7.1 ms, 13.8 ms | 2.1 to 3.3 ms, 3.9 ms |
| A client-rendered app of 2,000 cards with shadow DOM (`/app`) | 22,010 | 153 nodes, 705 walked | 2.6 to 3.1 ms, 4.9 to 5.1 ms, 7.3 ms | 4.0 to 9.3 ms, 15.8 ms | 6.3 to 7.2 ms, 12.2 ms |
| The same app with 20,000 cards | 220,010 | 153 nodes, 705 walked | 11.8 to 12.7 ms, 17.4 to 20.9 ms, 30.8 ms | 31.6 to 31.7 ms, 38.8 ms, cut at 30 ms | 12.4 to 20.8 ms, 25.2 ms |
| The storm's rows as elements with no role, with text and a button each | 21,011 | 2,000 nodes, cut at that budget | 17.0 to 18.4 ms, 30.7 to 31.0 ms, 33.0 ms | 26.1 to 31.1 ms, 33.5 ms | 15.0 to 16.3 ms, 18.8 ms |
| The storm's rows as bare nested elements | 36,011 | 16,000 to 19,000 walked, cut at 30 ms | 30.1 to 30.2 ms, 30.4 ms, 30.5 ms | 30.6 to 31.0 ms, 33.2 ms | 30.1 to 30.3 ms, 30.4 ms |

A page with structure is outlined in a few milliseconds whatever its size,
but for the 20,000 cards, where counting the items past the first 50 takes
most of the time; one with none, as a page of nested `<div>`s, takes its
whole 30 ms, and at four times slower so do the largest. No walk took more
than 39 ms. The first outline after the page changed can take longer than
the next ones, as reading what is shown makes Chrome apply the change to its
styles first, which the recorded outline of the 20,000 cards shows. The
storm never settles: its outline was taken 3.0 seconds after the click, the
others 1.5 to 1.6 seconds after, half a second without a change and then up
to a second for the page to be idle, which the storm's animation, in the
same renderer, kept it from being. A frame whose outlines were cut short
waited twice as long for its next each time: its third outline came 4
seconds after its second. On a GitHub Actions Linux runner (AMD EPYC 7763,
Chrome 156) the same walks took 14 to 33 ms on average, and single calls up
to 50 ms, where the shared machine paused them. So the test fails if the
median walk goes more than 15 ms past its 30 ms, or 60 ms with the main
thread slowed four times, as a step between its looks at the clock takes
four times as long then, if the 95th percentile call takes over 120 ms, far
past what a step beyond the budget costs, since a walk that stalls does so
again where a pause of a shared machine lands on one call of a run (the
outline test checks with a clock that jumps that the budget stops a walk),
if a frame's gap, as its agent reports
it, does not double after an outline cut short or its next outline comes
sooner, or if the agent takes one more than once a second in a frame. Which
budget a walk reaches first, its nodes or its time, depends on the machine,
so what a walk keeps and how far it goes are checked on an outline taken
with a clock that never runs out. The numbers above are from fast hardware:
the outline walk is still to be measured on a mid-range Windows machine,
which has to be done before a release offers the Standard preset, as this
version does, and has not been yet; the slowed run is an estimate.

### Snapshots and screenshots

With **Page snapshots** on, the extension records the page as it stood,
after its scripts ran, as a **snapshot**: one `snapshot` event of a tab,
whose documents, one a frame, are HTML that opens from disk and that
nothing in it can run, with the stylesheets, fonts and images it uses named
by the bodies the capture stored ([docs/events.md](events.md#snapshot)).
With **Screenshots** on, it records what the tab showed too, as an image.
Both are kept as blobs, so both need a server whose operator lists the
[`blobs` feature](protocol.md#blobs); on a server without it, or with
uploading off, the policy pins them off (`off: {"snapshots": "server"}`),
and the popup says so before Start, under the Record choice: "Uploading is
off: snapshots and screenshots are not recorded, since this browser keeps
them only on their way to the server", or that the server does not store
them, with how large a body it takes when that is less than the record
keeps, and, when the server lists other features, as this release's do,
that its operator can enable blobs; a server that lists none, as one of
release 1.0, is not said to have them to turn on. This holds for **Full site** too, which records the rest with
uploading off, and differs from the design, whose Full site keeps
everything in the browser then (design 13.5): a snapshot is nothing but
references to its blobs, this version keeps blobs in the browser only on
their way to a server (a capture recorded with uploading off keeps its
bodies inline in its entries), and **Save .har** carries no event's
blobs, so a snapshot recorded locally could never be read back. `netcapture snapshot` writes a
snapshot as a folder, `netcapture screenshot` a screenshot as its file
([docs/cli.md](cli.md)), `netcapture export --format wacz` a capture's
snapshots as records and each page's first screenshot as its thumbnail,
and `export --format bundle` each screen's latest of both
([docs/export.md](export.md)). The application's web UI lists a capture's
snapshots under Snapshots, each to view or to download as that folder, zipped,
while the server serves blobs (`view=blob`), every blob checked against its
digest: a page that cannot hash, one not served over HTTPS or from localhost,
saves none. **View** shows the snapshot in a frame with an empty sandbox, at
the viewport it was recorded with, scaled to the width there is and opened
where the page was scrolled to, with a switcher for the frames stitched into
it, where it runs nothing and its links and forms do nothing
([SECURITY.md](../SECURITY.md#the-snapshot-viewer); what it cannot show is in
[docs/events.md](events.md#snapshot)). A Timeline event's panel shows the
nearest screenshot, and the nearest snapshot to view. The extension renders
nothing of a snapshot, and the reference server has no viewer.

- **When.** A tab's top-frame agent asks for one once its page has settled
  after it loaded (once the tab is shown, and the page's fonts are ready or
  a second has passed), after a route change, and after a click, a submit
  or Enter when the page then shows something else: with Outlines on, an
  outline 10 nodes or more apart from the one at the last snapshot, or a
  dialog, a menu, a tab panel or a listbox it did not show; without, 20
  elements added, a dialog or an alert, or the class, `hidden`, `open`,
  `style`, `aria-hidden` or `aria-expanded` of an element holding 20 or
  more changed, as a page that shows a modal by removing a class does. The
  popup's **Snapshot now** takes one at once, of the tab it was opened
  over, and **Stop recording** one of each tab recorded, waiting at most 3
  seconds for them: one not done by then, or whose screenshot is not, is
  recorded as skipped for the time (`timeout`), and nothing of it after. A
  tab is snapshotted at most once every 2 seconds, but
  for those two: one asked for sooner waits for its time, and one asked for
  meanwhile takes its place, the one it replaced recorded as skipped for
  the rate. A capture takes at most 600; a snapshot cut short by a budget,
  or to fit one upload, or too large to store at all, doubles the time
  before its document's next, and a document cut short
  twice is snapshotted only at its load and by Snapshot now.
- **Which frames.** The service worker surveys the tab's frames, each
  agent saying where it is, its index in `window.frames` of each frame
  above it from the top, and the size and visibility of its own frames, and
  takes in at most 8: the top frame, then the frames on its site (its host
  without `www.`, and every name under that, as the page sites match),
  those a person clicked or typed in (a focus alone, which a script or an
  autofocus can make, is not), and the others shown at least 200 by 100 CSS
  pixels, a frame only when the frame it is in is taken. A frame with no agent of its
  own, as some `about:blank` and sandboxed ones, is serialized by the frame
  it is in when that can read it. The others, small frames of other sites
  as advertisements are, stay placeholders with their URL.
- **How.** Each chosen frame's agent serializes its own document
  (`page/snapshot.js`), in one synchronous walk that changes nothing,
  writing its frames as placeholders that name their index and a nonce the
  worker drew for the snapshot, so that nothing the page wrote can be taken
  for one. The worker asks each frame through `chrome.scripting`, which
  reaches a frame's agent whether it is armed or not and runs nothing in
  the page's world: no `postMessage` passes between frames, which a page
  could see. It then waits for the requests under way to be filed, at most
  3 seconds, stitches the documents from the deepest frame up, each
  frame's placeholder becoming its document's digest, masks the values
  typed into credential fields where their text, or an attribute that
  holds words (a value, a title, an alt, a `data-*` attribute, a link's
  URL), has one as a word of its own, never in the markup (tag and
  attribute names, `type`, `for`, `class`, styles, resource paths), so
  that a password such as "password" leaves `type="password"` as it is,
  and hashes them. Canvases are
  encoded to WebP after the walk, off it, at most 16 megapixels in all. A
  tab that loads another page while its snapshot or screenshot is under
  way, or whose top frame the survey finds on a page not recorded, records
  neither.
- **Resources.** With snapshots on, every stylesheet, font, image and media
  body is a blob at any size, and the extension keeps a map of what it
  stored, by URL, redirects included, also across a worker restart. Each
  snapshot carries its resource map, from it: the body of each resource its
  documents name, and of each the page loaded, by each URL it was asked for,
  a redirect's included, as an @import or a font only a stylesheet names,
  up to 1,000, through up to 5 redirects, with the URL a redirect led to,
  which a stylesheet's own relative URLs resolve against, and how many it
  names that the capture has no body for (`missing`), as a stylesheet
  loaded before recording started, or one this browser could not write. A
  linked stylesheet a script changed since the agent first saw it is
  written from its rules, its own URLs resolved where a redirect served it
  from, which the worker tells the agent from that map, as Chrome tells a
  page nothing of a redirect. A
  stylesheet larger than 16 KB is a part of its own, as a canvas is, at
  most 1,000 a snapshot, so that its event always fits; one the agent
  wrote before in the capture, unchanged, is named by its digest and
  neither read nor sent again, once the snapshot that wrote it is stored.
- **Screenshots** are taken after each snapshot of a tab's top frame, or
  with Page snapshots off after each of its outlines, or with neither when
  a snapshot would be, and once for Snapshot now and once for Stop, which
  take their own whatever their outlines: the debugger's `Page.captureScreenshot`, as WebP at
  quality 60, of the visual viewport, at most 1,280 pixels across at one
  pixel per CSS pixel, which Chrome encodes. Only of the active tab of a
  window that is not minimised, whose page is visible, at most one a tab
  every 2 seconds, 600 a capture; one not taken is recorded with why
  (`hidden`, `rate`, `timeout`, `cap`). **Screenshots are not masked.**
- **Uploading.** A snapshot's documents and screenshots, which rarely
  recur, are uploaded without asking `have`; its parts and the resources
  are asked about, and uploaded once a project. The chunk that carries the
  event goes once the server has them all. A server that stops taking
  blobs is sent the event without its references, `_blobSkipped` in their
  place, and a gap says so: nothing under an event's detail is put back
  inline.

#### What a snapshot costs

A snapshot's walk runs on the page's main thread, in one synchronous call,
so its time is what the page cannot use meanwhile. It is bounded by its
budgets: 100,000 elements, 8 million characters (fewer when one upload to
the server carries less, as on Vercel, where the worker then cuts a document
still too large where one upload ends) and 250 ms, the clock read
every 32 nodes passed, before each form field, and every 32 rules of a
stylesheet read from its rules, past which it stops, closes what is open
and says so: a stylesheet is cut among its rules, and a run's count ends
where the walk did. A stylesheet written as a
part of its own counts toward the characters, and one text, attribute,
field's value or stylesheet longer than the characters left, as a large
JSON response Chrome shows in one `<pre>`, is cut where they end, never
read or escaped whole. Past a long run's first 100
rows, items or options, the rest are counted as the walk passes them, not
walked, and a stylesheet
the capture's agent wrote before, unchanged, is not read again. Nothing
reads the whole page ahead of the walk, which is what keeps its cost from
growing with the page past the budget: what Never describe keeps out is
tested on each element the walk reaches, and a tree's labels are found once,
not through each field's own list, which walks the whole tree for each
field whenever the DOM has changed. Canvases
are encoded after the walk, asynchronously. The `snapshot-cost` browser
test ([test/e2e/README.md](../test/e2e/README.md)) times `take()` in the
agent's world, a first call of a capture and 20 after it, as is and with
the page's main thread slowed four times, `finish()`, which encodes the
canvases, and the snapshots the agent takes while recording, as it
measures them itself. On an Apple A18 Pro with Chrome 156 on macOS, over
three runs on 2026-10-30, the ranges of the three:

| Page | Elements | Written | First call | Then: median, 95th percentile, largest | Slowed 4x: median, largest | While recording |
|---|---|---|---|---|---|---|
| A server-rendered admin table of 500 posts (`/admin/posts`) | 10,026 | 2,026 elements, 65 KB | 23 to 42 ms | 6.7 to 9.6 ms, 9 to 17 ms, 17 ms | 22 to 25 ms, 34 ms | 10 to 13 ms |
| A client-rendered app of 2,000 cards with shadow DOM (`/app`) | 22,010 | 1,410 elements, 44 KB | 23 to 48 ms | 5.4 to 8.1 ms, 8 to 13 ms, 13 ms | 21 to 26 ms, 31 ms | 12 to 13 ms |
| The same app with 20,000 cards | 220,010 | 1,410 elements, 44 KB | 36 to 98 ms | 17 to 24 ms, 26 to 33 ms, 33 ms | 72 to 95 ms, 104 ms | 25 to 36 ms |
| A table of 3,000 rows that changes every animation frame (`/outline/storm`) | 21,017 | 717 elements, 14 KB | 15 to 21 ms | 2.2 to 2.6 ms, 4 to 5 ms, 5 ms | 7.6 to 11 ms, 19 ms | 2.7 to 3.3 ms |
| The storm's rows as bare nested elements, which no long run collapses | 36,011 | 36,011 elements, 530 KB | 134 to 150 ms | 106 to 132 ms, 127 to 158 ms, 158 ms | 254 ms, 258 ms, cut at 250 ms | 107 to 155 ms |
| The snapshot cases page, with its 7 frames, its linked, inline and adopted stylesheets, one of 34 KB, and canvases (`/snapshot/cases`) | 986 | 440 elements, 13 KB | 30 to 40 ms | 1.7 to 2.2 ms, 4 to 6 ms, 6 ms | 3 to 7 ms, 18 ms | 4 to 7 ms |

A page with long runs is snapshotted in a few milliseconds whatever its
size, but for the 20,000 cards, where passing the cards to count their run
and the two queries below take most of the time. The first call of a
capture costs 15 to 30 ms more on any page, as the serializer runs cold;
it also reads every stylesheet from its rules, about 4 µs a rule, and makes
Chrome bring its styles up to date, which the sheet cache spares the next
ones. A page of nested elements with no structure is walked whole, about 3
ms a thousand elements, and with the main thread slowed four times reaches
the time budget and is cut short, as designed. Encoding the cases page's
canvas took 2 to 6 ms, 3 to 33 ms slowed, after the walk. Slowed 36 times,
which on this machine is about what four times is on a GitHub runner (an
AMD EPYC 9V74), no page's median walk went past 275 ms, however large the
page, each cut short where it reached the budget.

What no look at the clock can stop is one call into Chrome, and three can
take time with the size of the page, each once a walk. The query for a
document's labels, as its first field is read, and the query for the
password fields the walk did not reach, after it and only while the time
lasts, take about 2.4 ms each on the 220,010 elements. On that page the
first of them is the longest step between two looks at the clock, which
the test prints: 3 to 5 ms as is, 13 to 19 ms slowed four times, 105 to
200 ms slowed 36 times. And the first scroll position read makes Chrome
bring style and layout up to date. On a page that has rendered since it
last changed, that is nothing; right after a change to the style of the
root of the 220,010 elements it is 100 to 160 ms, and 4 to 5 seconds
slowed 36 times. The page owes that work to its next frame, and the walk
counts it, so when it takes the whole budget the walk stops at its next
look, having written little.

The test fails if the median walk goes more than 60 ms past its 250 ms, or
240 ms slowed, however many times (`SNAPSHOT_COST_SLOWDOWN`, four by
default), if a clock that jumps runs out among the 20,000 cards and the
walk does not stop there, if the 20,000 cards
are written as more than twice the 2,000, if most walks of them or of the
admin table are cut short, or if a snapshot the agent took while
recording took more than its budget allows. It judges by the median and
by most calls, never by one: a shared machine can pause any one call far
past the budget, so the first call and the largest are notes. These are numbers of fast
hardware, and the slowed run an estimate: the serializer is still to be
measured on a mid-range Windows machine, which design risk 3 asks for.
Release 1.3.0, the first to offer the Full site preset, went out without
that measurement, and the preset is one a user has to choose.

With the **Full site** preset, every stream on at once, the `full-site`
browser test's walk of the snapshot cases page took its four snapshots,
at the load, after the dialog, by Snapshot now and at Stop, in 13.1, 2.5,
1.3 and 1 ms of the page's main thread in one run, and 19.2, 3.4, 2 and
2.2 ms in another, as the agent measures them itself (`ms`): the first
reads every stylesheet from its rules, the next are spared by the sheet
cache, as above. Full site adds no page code of its own: its streams cost
what each costs alone, which this section and [Browser messages and
storage](#browser-messages-and-storage) give.

### Browser messages and storage

With **Console** set to **Browser messages**, a capture records the warnings
and errors the browser itself logs in the pages on the page sites, as `log`
events. With **Storage** on, it records what those pages keep: their Web
Storage, as `storage` events, the schemas of their IndexedDB databases, as
`idb` events ([docs/events.md](events.md#the-background-stream)), and the
attributes of their cookies, on the entries (see
[What is recorded](#what-is-recorded)). Both need the server's `events`
feature for their events, as all page activity does; cookie attributes go
with the entries to any server.

- **The browser's messages** come from the debugger's Log domain, which is
  enabled on every session of a recorded tab, its frames' and workers'
  included. It reports what the browser says, never what the page's
  scripts log: that, and the errors scripts throw, the debugger reports
  through its Runtime domain, which pages can tell is enabled, and which
  the extension never enables. Of each tab, only warnings and errors are
  kept, at most 10 a second and 2,000 a capture, a `gap` saying what was
  over; not those Chrome kept from before the tab was attached, which it
  repeats once the domain is enabled (a frame or a worker attached later
  is heard from its start), nor those of a page Chrome prerenders until it
  is shown, nor a failed request's when the request is an entry, which
  says as much, nor those of an out-of-process frame or a worker the
  exclude filter leaves out, or that such a frame started, or of the
  netcapture server. A frame in the page's own process logs on the page's
  session, which does not say which frame logged: its messages are left
  out only by the URL they name, and those of a frame inside an element
  **Never describe** keeps out cannot be told apart from the page's.
- **Web Storage.** Chrome does not let an extension's debugger use its
  DOMStorage and IndexedDB domains, so the [page agent](#the-page-agent)
  reads storage from inside the page, in its isolated world, which shares
  the frame's origin, and so its storage, with none of the page's scripts.
  It hooks nothing, and a page cannot tell it is read. Nothing is read in a
  frame inside an element **Never describe** keeps out, checked again at
  each read, since a page can move a frame. Once armed, it reads its frame's
  `localStorage` and `sessionStorage` as a baseline, at most 1,000 keys of
  each, and then about once a second, sending what changed: less often where
  a read costs more, so that reading takes at most 0.4% of the main thread,
  but at least every 10 seconds, and every 10 seconds while the page is
  hidden; once more as the page is hidden or goes, and at Stop, which waits
  for it. Local storage is the origin's in every tab, so the service worker
  keeps what each area held as last read, and records a change two agents
  see once: each key with a fingerprint of its value, its length and a hash,
  never the value. A value over 8 KB is recorded by its length and the
  SHA-256 of what masking left of it; on a server with the `blobs` feature,
  for a capture whose bodies are stored once, as a blob, which the event
  refers to, at most once a minute for a key, since a page may write a large
  value at every change, and only while the blobs waiting in this browser
  are under their limit and one upload carries it; the digest says why
  otherwise. At most 50 events a second a tab, after a burst of 100, and
  10,000 a capture, the schemas counted with them, and at most 500 areas and
  50 databases an origin told apart; what is over is a `gap` that names the
  kinds left out.
- **IndexedDB schemas.** The agent lists its origin's databases and opens
  each without a version, which never upgrades it, for its stores, their
  key paths and indexes, and how many records each holds, never a record:
  the stores from a transaction that makes no request, then each store
  counted in a read-only transaction of its own. Chrome counts a store by
  walking every record, and holds the page's writes to it and its
  upgrades until the count ends, so the agent counts at most 10,000
  records of a store, walking at most twice as many, and says of one
  holding more that it does (see
  [What reading storage costs](#what-reading-storage-costs)). It closes
  the database once read, at once should the page ask for a newer
  version, giving up the count under way, and as soon as it opens when
  the agent gave up waiting for it first (an open waits behind a page's
  upgrade, at most 1.5 seconds here), so that the page is never held up.
  It reads them a second after its document has loaded, when the page has
  opened and upgraded its own, at Stop, and whenever the debugger's
  Storage domain, which the extension may use, says the list of the
  page's databases changed, which it says of the storage key of the
  tab's top frame (Chrome 142 and later give it as `Storage.getStorageKey`,
  older ones as `Storage.getStorageKeyForFrame`). Should the debugger not
  say, for any reason, a `gap` of `idb` events, reason `untracked`, says
  that a database the page creates and deletes between two reads is not
  recorded. Only the lowest armed frame of an origin in a
  tab reads them, since the others would read the same. A schema is
  recorded when it differs from the last recorded for that database, and
  a database no longer listed as deleted.
- **Cookies.** Chrome reports with each request the cookies it considered,
  and with each response those it refused to store. With Storage on, the
  entries' cookies gain what it says (see
  [What is recorded](#what-is-recorded)); with Storage off, they are
  recorded as before, parsed from the headers.
- **Masking.** With [Mask credentials](#credential-masking) on, a log
  message's text and URL, and a storage key, are masked as free text: the
  URLs in them as URLs, then credentials written as `name=value` or
  `"name": "value"`, card numbers written in groups, and the values typed
  into credential fields, once the page agents have handed over those
  typed before, as a request is: the debugger can report a message about
  a URL a page made of a password before the agent's port has said what
  was typed. A storage value is masked whole when its key
  names a credential, when it is a card number, and when it is a value a
  credential field held, as it was typed, URI-encoded, JSON-escaped or as
  `JSON.stringify()` writes it, quotes and all; otherwise it is masked as a
  request body is, a JSON value leaf by leaf, keeping the rest of its
  bytes, a JSON string by what it holds, and as text by the values typed
  into credential fields. The page agent masks first, before it sends what
  it read, by every value a credential field of its document held, which
  it keeps for as long as the document lives, wherever the masker finds
  one in a request body: a stored value that is one, however short, as it
  is, URI-encoded, JSON-escaped or as a JSON string, whole, and a JSON
  leaf, escapes and all, a field of a form or a query or XML that is one
  of 4 characters or more, and text that holds one of 6 or more, there,
  in what a stored JSON string holds too; and whole, a value still
  holding one of 6 characters or more as typed after that, between
  characters that are neither letters nor digits, where no reading of
  the masker reaches it, as XML inside a JSON leaf, JSON three deep or a
  key, which a request body would keep; a value a page encodes
  another way, in base64 or URI-encoded twice, is not recognised, in
  storage as in a request. A page that stores a password field at each input
  stores each state of it, its first characters too, which any read can
  catch, and the agent's values outlast a restart of the service worker.
  This masking runs on the page's main thread, so the agent first looks
  at a value's escapes, in one pass, and hands the masker only a value
  that holds a typed value as it is, or an escape that could read as part
  of one in some reading of the masker's: JSON, markup, forms and URLs
  full of escapes that cannot are sent as they are, and the agent masks
  by the values typed alone, leaving the names of credentials and card
  numbers to the service worker (see
  [What reading storage costs](#what-reading-storage-costs)).
  Those include a credential already in a field when the capture starts,
  or filled in by a password manager, which the agent reads from the
  page's password, one-time-code and card fields at each read, and hands
  the service worker as it does one typed, so that the agents of the
  origin's other tabs, which share its local storage, have it masked too.
  The service worker masks the rest, by the values typed in every frame in
  the last minute, once the agents have handed over those typed before. **Sign-in tokens, and any other value a server issued, are kept**,
  as cookies are: a capture with Storage on is as sensitive as one with
  cookies, and the popup says so beside the switch.

#### What reading storage costs

A read of an area runs on the page's main thread, in one synchronous call
of the agent's: the Storage API's `key()` and `getItem()` for each key, and
a comparison with the last read. Chrome hands the agent the strings its
storage cache holds already, so a read copies little. The
`background-stream` browser test
([test/e2e/README.md](../test/e2e/README.md)) has the agent read pages
holding 1,000 values of 1,000 characters and 200 of 10,000 for 12 seconds,
with a change every 3 seconds, as is and with the page's main thread
slowed four times, as the agent measures each read itself, and times a
read and its comparison alone, 20 times. A read includes what the agent
masks of it first, and its look at the page's credential fields (see
Masking above). On an Apple A18 Pro with Chrome 156 on macOS, over five
runs on 2026-10-29, the ranges of the five:

| Page | Reads in 12 s | Median, 95th percentile, largest | Share of the main thread | A read and its comparison alone, median | Slowed 4x: median, largest |
|---|---|---|---|---|---|
| 1,000 values of 1,000 characters | 10 to 12 | 1.5 to 2.1 ms, 2.4 to 3.7 ms, 2.4 to 3.7 ms | 0.13 to 0.20% | 0.2 to 0.4 ms | 0.8 to 1.0 ms, 1.2 to 2.1 ms |
| 200 values of 10,000 characters | 12 | 0.2 to 0.5 ms, 0.5 to 1.4 ms, 0.5 to 1.4 ms | 0.03 to 0.06% | 0.1 ms or less | 0.1 to 0.5 ms, 0.4 to 4.2 ms |

The largest read is the first, the baseline, which also sends every value.
Slowing the main thread did not make reads slower here: they are mostly
the storage cache's, which runs as fast whatever the throttling, and
`performance.now()` counts 0.1 ms steps in a page that is not
cross-origin isolated. A page that keeps its storage under 1,000 keys and
a few million characters costs well under 1% of its main thread; the agent
reads a costlier one less often, so that its share stays at 0.4% or less.
The test checks that the agent reads at most once a second and takes less
than 2% of the main thread, which a slow machine still holds to.

Once a credential has been typed, a read also masks what the page stores
by it (see Masking above), on the same thread. The same test has the
agent read a third page, its password field filled in before Start,
whose 100 values of 1,000 characters and three of 200,000 full of
escapes the page writes again at each change: JSON with JSON strings,
line breaks and URL-encoded URLs in it, HTML with references, and a form
of URL-encoded URLs whose last field is the password, URL-encoded. The
agent's look at the escapes passes over the first two, and hands the
masker the third alone, at most one value a read, which the test checks
from what the agent says of itself. On the Mac, over two runs on
2026-10-29, the ranges of the two:

| | Reads in 12 s | A read: median, largest | The value masked: median, largest | Share of the main thread |
|---|---|---|---|---|
| As is | 2 to 3 | 17 to 37 ms, 33 to 37 ms | 9.8 to 22 ms, 19 to 22 ms | 0.53 to 0.59% |
| Main thread slowed 4x | 2 | 87 to 103 ms, 87 to 103 ms | 56 to 65 ms, 56 to 65 ms | 1.3 to 1.4% |

A value that holds a typed value is masked in one call of the masker,
which takes the longer the longer the value: a page that writes such a
value at each action has the agent's read, after it, be one task of its
main thread of that length. The agent then waits longer before its next
read, up to 10 seconds, which is why the share here is over 0.4%: the
test checks that it is no more than 0.4% and a read every 10 seconds,
which no machine's speed changes. A value with no typed value in it costs
the look alone, one pass over it, a tenth of what the masker costs or
less.

A schema read runs off the main thread, in the database's own process,
but holds each store while it counts its records: the page's writes to the
store, and its upgrades, wait for it. Chrome counts a store by walking
every record, which takes the longer the more it holds: on the Mac above,
130 to 180 ms for 300,000 records and 580 ms for 1,000,000. So the agent
walks at most 20,000 records of a store, and says of one holding more
than 10,000 that it does (see
[Browser messages and storage](#browser-messages-and-storage)), which
holds a store about as long whatever it holds. The same test gives the
page of 1,000 values a database whose store holds 500,000 records, and
the page of 200 values one of 20,000, and has the agent read its schemas
again each time the page creates or deletes a small database, every 3
seconds; then, with each page's other databases deleted, it has the agent
read the schemas 10 times, and times how long each count held the store,
as the agent measures it, and Chrome's own count of the store, 3 times.
On the Mac, over four runs on 2026-10-29, the ranges of the four:

| | The agent's count of 20,000 records, median | Of 500,000, median | Chrome's own count of 20,000, median | Of 500,000, median |
|---|---|---|---|---|
| As is | 2.4 to 3.5 ms | 2.0 to 3.1 ms | 4.3 to 5.0 ms | 114 to 236 ms |
| Main thread slowed 4x | 4.2 to 5.0 ms | 4.5 to 4.8 ms | 6.8 to 8.7 ms | 213 to 273 ms |

On a GitHub Actions Linux runner (Intel Xeon Platinum 8573C, 2 CPUs,
Chrome 156), in one run on 2026-10-29, Chrome's own count of the 500,000
records took a median of 12 ms (31 ms with the main thread slowed), and
the agent's counts while recording held the store a median of 6.3 ms
(14.9 ms): half the time Chrome's count took there, where on the Mac it
was a fiftieth or less. How the agent's count compares with Chrome's
depends on the machine; that it stops at 10,000 records does not. So the
test checks what holds on any machine: that the agent says of both
stores that they hold more than 10,000 records, as it reads them and in
the capture, and that it holds the store of 500,000 no longer than the
one of 20,000, a median at most twice that and 1 ms.

### Value links

With Actions on, the service worker compares what a person committed with
what the requests and WebSocket frames of the same tab send, and records
where each value went as a `link` event ([docs/events.md](events.md#value-links)):
`form:post[title]`, `body:$.variables.name`, `query:q`,
`part:post[cover]`, `ws:3:$.text`. `netcapture fields` prints them as a map
from the fields on screen to the fields of the API
([docs/cli.md](cli.md)).

- **Compared as sent.** A request, and a frame a page sent, is compared
  as it was sent, once the page agents have synced and it is masked, so a
  credential's value is linked too: the link says why it was masked and,
  as every link, holds no value. A value is taken whole from its live
  value, a credential's in clear, and otherwise as its `input` event has
  it.
- **A credential only where it is masked.** A credential's value links
  only to a place of the request that masking replaced, and only exactly as
  it was committed: never to what it held while being typed, in another
  letter case or by its digits, nor to a place masking leaves in clear,
  such as a URL's path. A link there would say which part of a credential
  the capture holds in clear. A place masking replaced links nothing
  else: a value shown in clear linked there, as a search typed on the way
  to `summer2024 vacation photos` is to a typeahead that sent the password
  `summer2024`, would say what the masked one is.
- **Plain text, in memory only.** Values are compared trimmed, case-folded,
  by their digits, as a choice's option, as held while being typed, or as a
  prefix of what was being typed. What is compared is kept in the service
  worker's memory and nowhere else: the last 200 commits of each tab for 30
  minutes, and what its requests sent for a minute, at most 2,000 values a
  tab, so that a request sent while a field is typed into, as an autosave
  or a typeahead is, links once the value is committed. Each goes when its
  time is up, whether the tab sends anything more or not. Of a request, at
  most 5,000 values are read, from at most 1 MB of its body (a multipart
  body's parts whatever its length).
- **Only requests that could carry it.** A request links only to a value
  whose edit began before it started; a value shorter than 4 characters,
  and a checkbox's state, only within 10 seconds of the commit; and of the
  commits of one field, only to the latest it started after. A request in a
  tab where nothing is being typed or chosen is not read: it is held as it
  was sent for 2 seconds, at most 100 a tab, and read only if the service
  worker hears meanwhile of an edit that began before it, as a page that
  sends what was pasted at once does before the edit is reported. A tab
  whose page goes where page activity is not recorded, or that closes,
  compares what was committed in it only with what its page sent before,
  which may come once the agents have synced, for a minute, and what is
  typed there, whose live values still mask, is no edit for value links:
  an edit begun there and committed once the page is back counts from
  then.
- **Caps.** At most 20 links a request or frame, and 50,000 a capture; past
  them, a `gap` with the reason `cap` says how many were dropped.

## Credential masking

With **Mask credentials** on, as it is unless turned off, the secrets a person
types are replaced with `[masked:<reason>]` before an entry is stored. They
never reach the extension's IndexedDB queue, an upload or **Save .har**.
These are passwords and passphrases; one-time, backup and recovery codes;
card numbers and card security codes; PINs; and security answers, seed
phrases and private keys. Credentials that machines issue (cookies, bearer,
access, refresh and id tokens, client secrets, API keys, CSRF tokens, OAuth
`code` and `state`) are not masked: **Redact cookies and auth headers** covers
them in headers.

**Where.** Everywhere a request carries what was typed:

- the request URL and its query string, and the password of a URL's userinfo;
- the headers that carry URLs: `:path`, `Referer` and `Origin` of requests,
  and `Location`, `Content-Location` and `Link` of responses, with
  `response.redirectURL`;
- `_initiator.url` and the URLs of its stack frames, `_target.url`, and the
  titles of the capture's pages: a document's title by the same rules, as if
  it were a URL (the credentials of a query string in it, whatever comes
  before it, and nothing else of its text), and the URL of a page whose
  document has none. Chrome titles such a document with its URL as it shows
  URLs, without `http://` or a user name and password and with escapes
  decoded, as `localhost:3000/login?password=päss%21word` for
  `http://localhost:3000/login?password=p%C3%A4ss%21word`, which is taken
  for no title, and the page keeps its URL, masked. A login form
  sent with GET puts the password in the next page's URL, and so in the
  `Referer` and initiator of everything that page loads;
- the URLs in [page activity](#page-activity), and a navigation's title as
  a page's is; and a prompt's answer when the prompt asks for a credential;
- request headers: the password of `Basic` credentials in `Authorization` and
  `Proxy-Authorization`, which are encoded again as
  `user:[masked:password]`, and the value of a header that is not a standard
  one and whose name says what it holds, such as `X-OTP`;
- request bodies: JSON (whatever its declared type), urlencoded and multipart
  forms (the text fields, also of a form that uploads a binary file, and a
  file part of a type of text, such as the Blob of JSON a page appends to a
  `FormData`, read as a body of that type, its paths under its field's name,
  as in `user>$.password`), XML and GraphQL, with the string arguments
  written into a GraphQL query; and one level of JSON or form data held in a
  string. Text in none of these formats,
  and any body over 1,000,000 characters, is scanned for `"name": "value"`
  and `name=value` pairs and for card numbers written in groups. A
  `name=value` pair that begins a line is read to the end of the line, as a
  `text/plain` form writes each field, unless `&` and another `name=` come
  first; elsewhere a value ends at a space, a quote, `;`, `<`, `>` or `&`.
  A `text/plain` or multipart form that a page in a legacy charset submits,
  and a body whose type says it is text that a page built as bytes (an XML
  Blob in ISO-8859-1: `fetch` and XHR write a string or a document in
  UTF-8, whatever the page's charset), are recorded as base64 when their
  bytes are not UTF-8, and are read byte by byte, since such charsets keep
  ASCII as it is. Other binary bodies are left as they are;
- the text frames a page sends over a WebSocket, each whole, before it is
  clipped;
- with [Actions or Outlines](#page-activity) on, the values typed into
  credential fields on the page, whatever name a request sends them under:
  see **Typed values** below;
- with **Console** and **Storage** on, the browser's messages and what the
  page stores, by the same rules (see
  [Browser messages and storage](#browser-messages-and-storage)).

The URLs of tabs that could not be attached or detached, which the popup
lists and the extension keeps with its state, are masked too.

**Which values.** A value is masked by the name it is sent under: a JSON key,
a form or query field, an XML element or attribute, a GraphQL argument, a
request header. The name, and the name of its parent, as in `user[password]`
or `{"card": {"number": …}}`, are split into words at every character that is
not a letter or a digit and at camelCase boundaries, lower-cased, with
trailing digits dropped, and looked up:

| Reason | Words or phrases |
|---|---|
| `password` | password, passwd, passwort, kennwort, pwd, pw, pword, pass, passphrase, passcode, senha, contrasena, contraseña, wachtwoord, salasana, losenord, "mot de passe" |
| `one-time-code` | otp, totp, hotp, "one time", "verification code", "verify code", "mfa code", "2fa code", "tfa code", "sms code", "backup code", "recovery code", "recovery key" |
| `card` | "card number", cardnumber, "cc number", ccnum, "credit card", "debit card"; `pan` holding only digits; `number` inside a name with "card" |
| `card-security-code` | cvv, cvv2, cvc, cvc2, csc, cvn, cav2, "security code", "card code", "card verification" |
| `pin` | pin, "pin code" |
| `credential` | "security answer", "secret answer", "memorable word", "memorable information", "seed phrase", mnemonic, "private key" |

Words are whole: `passwordConfirm` and `new_pin2` are masked, `footprint` and
`pinned` are not, and `boardingPass` is, since `pass` is a word. Bare `token`,
`secret`, `key`, `auth`, `code` and `state` are machine-issued and are not
masked. Booleans, nulls and empty strings never are.

A card number is masked whatever its name: 12 to 19 digits, spaces and
dashes allowed, with the prefix and length of a card brand's issuer numbers
(Visa, Mastercard, American Express, Discover, JCB, Diners Club, UnionPay,
Maestro, RuPay, Verve, Troy, Mir, UATP) and a valid Luhn check digit. Not
under a name that makes it an identifier: id, ids, uuid, guid, ref, order,
invoice, tracking, phone, tel, msisdn, imei, iccid, gtin, ean, upc, isbn,
sku, ts or timestamp. Inside longer text of at most 4 KB, such as a note,
only a number written in groups (4-4-4-4, 4-4-4-4-3 or 4-6-5) is masked.
When four groups and a fifth of three digits are no card number, the four
are tried alone, so a card number followed by its security code is masked
and the code is left.

**Encodings.** A value is read as the server reads it, and replaced where it
lies in what was sent, written there as text is written in its place, so
that the body still reads:

- in JSON, through its escapes (`\u0026`, `\"`); in URLs and urlencoded
  bodies, percent-decoded as UTF-8, with `+` read as a space. A page in a
  legacy charset sends its forms in that charset: when a form's or a query
  field's bytes go beyond ASCII, the live-value rule (see **Typed values**)
  reads them as ISO-8859-1 and windows-1252 too, since such bytes can be
  UTF-8 as well (`Ö²` is `%D6%B2`, which is UTF-8 for U+05B2), and
  `%uXXXX` as JavaScript's `escape()` writes it; and in urlencoded,
  multipart and `text/plain` forms alike it reads the numeric character
  references (`&#1087;`) such a form writes for a character its charset has
  not;
- in XML, with its references decoded: the five names XML defines
  (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`), and characters by decimal
  (`&#38;`) and hex (`&#x26;`) number, with any leading zeros. An element's
  text is all its character data between two tags, its CDATA sections and
  the text around them, which comments do not interrupt, and a value of
  several parts is replaced whole. Line ends are read as line feeds, and in
  an attribute a tab or a line break as a space. A reference to a name XML
  does not define, as HTML has (`&eacute;`), is read as it is written, and
  stands for any one character when the value is compared with a typed one
  (see **Typed values**), provided the rest of the value gives at least 4
  of its characters and at least half of them: a run of `&nbsp;` is no PIN.

**Typed values.** With Actions on, the page agent classifies the fields a
person types into, as [docs/events.md](events.md#what-is-masked) lists them,
and masks a credential's value on screen, in its `input` events, before it
leaves the page. It also tells the service worker, in memory only, the
value each credential field holds while it is edited, and the one it
committed (see [The page agent](#the-page-agent)). With Outlines on and
Actions off, it masks nothing in events, as it records none, and still tells
the service worker those values, for outlines and requests alike. The
service worker masks every request with them, as their field's reason,
whatever their name:

- a value of a parsed body, query, form field, multipart field, XML element
  or attribute, GraphQL argument or sent frame, or a whole request header
  value, equal to one, as it is, trimmed, URI-encoded, with `+` for its
  spaces, or JSON-escaped, read as **Encodings** says, and in XML with each
  reference to a name XML does not define as any one character, and also as
  it is written, as a page that writes XML without escaping a value sends
  it (a tab in an attribute, `&lt;` typed as it is): a password the page
  sends as `{"p": …}` or as `<k>Tr0ub4dor&amp;3</k>`, a one-time code joined
  from six boxes and sent as `code`, or one in an `X-Verify` header;
- a query field of a response's `Location`, `Content-Location` or `Link`
  URL, and of `response.redirectURL`, equal to one: a redirect that keeps
  the query, as one that adds a trailing slash or `https` does, repeats what
  the request sent;
- a value of a JSON, urlencoded or XML response body (JSON by its type, or
  by how it reads unless it is HTML; at most 1,000,000 characters) that is
  one, whole, as an API that echoes what it was sent gives a password or a
  code back. `content.size`, and the response's `bodySize` and
  `Content-Length` where they gave the body's length as it was, are reduced
  to match. Nothing else of a response body is masked;
- in text that reads as no format, and in a body over 1,000,000 characters,
  a value of at least 6 characters wherever it stands between characters
  that are neither letters nor digits, as it is or as JSON, XML (`&amp;`,
  `&quot;`) or a URL (`%26`, `%20` or `+`) escapes it; and the same in that
  text read as an XML parser reads character data, its references decoded
  and the markup of its CDATA sections taken out, so that an XML body too
  long to parse, or one that does not parse, such as HTML, gives up a value
  written as references (`&#38;`, `&#x26;`), as XMLSerializer escapes an
  attribute (`&amp;`, `&lt;`, `&gt;` and `&quot;`, with `'` as it is) or
  across CDATA sections no more than a parsed one does;
- in a body read byte by byte, a value equal to one read as ISO-8859-1,
  windows-1252 or UTF-8, as a multipart text field next to a binary file
  holds it, masked where it is; a character a reference or an escape writes
  beyond those bytes, as a page in a legacy charset writes a letter its
  charset has not (`&#1087;`, `\u043f`), is read as itself among them;
- a binary body that holds one, as UTF-8, ISO-8859-1, windows-1252 or
  UTF-16 bytes, is left out whole: its `postData.text` is empty and says
  `_masked: "whole"`, its size as sent. So is a multipart form recorded as
  text whose file part, of a type that is not text, holds one, in any of
  those forms, as the same form would be with a binary file beside it.

A value with a lone surrogate, as a field cut inside an emoji by its
`maxlength` or by the page's script holds, is looked for in each of these
forms as it is and with U+FFFD in its place, as a form, `fetch`,
`XMLHttpRequest`, `TextEncoder` and a URL send it (`%EF%BF%BD` in a URL).
Outlines, titles and snapshots look for it both ways too.

The page sends a value after its agent sent it, but the debugger can report
the request, the frame or the navigation that carries it before the agent's
port delivers it, and Chrome the tab it opens: each is masked once the
agents have answered a sync (see **Live values** in
[The page agent](#the-page-agent)), so a one-time code a page sends the
moment its last digit is typed is masked as one sent later, as is one typed
in another tab.

It uses each field's latest value, for 60 seconds, and the value it last
committed, for 30 minutes, never what the field held on the way, and never
a value shorter than 4 characters: a three-digit security code is masked by
its name only. A value that masked a document's URL, as a GET form's does,
is masked for the rest of the capture, since what that page loads carries
its URL as a Referer long after. Each split box of a card number counts on
its own too, as a page may send the groups apart.

**How.** Only the masked values are replaced. Every other byte stays as it
was sent, so large integers, `1.50`, `%20` and `+` survive, and a body with
nothing to mask is unchanged. The marker is `[masked:<reason>]`: a JSON
string in JSON, so the body still parses; percent-encoded in URLs and
urlencoded bodies (`%5Bmasked%3Apassword%5D`), with `queryString` and
`postData.params` updated to match; as it is in headers, multipart fields and
XML. When a body was masked, `request.bodySize` and the `Content-Length`
request header give its masked length in bytes, so the length of the secret
cannot be read from them.

`_masked` lists where values were replaced, each place once:

| `at` | Where |
|---|---|
| `url:<field>`, `url:userinfo` | The request URL's query field, or its userinfo password |
| `header:<name>` | A request header, such as `header:authorization`, `header:referer` or `header::path`. `{"at": "header:content-length", "reason": "length"}` says the `Content-Length` header was rewritten to the masked length |
| `response.header:<name>`, `response.redirectURL` | A URL in a response header, and the redirect URL |
| `body:<path>` | The request body: `body:$.user.password` in JSON, `body:password` for a form field, `body:/Login/@password` in XML, `body:$.query>password` for a GraphQL argument, `body:$.payload>$.pin` for JSON inside a string, `body` for a card number or a typed value found in unstructured text, or a binary body left out whole |
| `response.body:<path>` | A typed value given back whole in a response body, such as `response.body:$.received.code`. `{"at": "response.header:content-length", "reason": "length"}` says the response's `Content-Length` was reduced to match |
| `initiator`, `target` | A URL of `_initiator` or `_target` |
| `frame:<n>:<path>` | The frame at index `n` of the entry's own `_webSocketMessages`, a segment's |

**What is not masked.** Response bodies, but for a typed value given back
whole (see **Typed values**), so a page that shows a secret back in its
text, or an API key, keeps it; the frames a WebSocket receives; cookies and the
tokens above; URL paths and fragments; a binary body, a body in UTF-16 and
a compressed one, but for the bytes of a typed value; a secret sent under a
name that says nothing of it, unless it was typed into a credential field
with Actions or Outlines on;
a typed value shorter than 4 characters sent under such a name; part of a
typed value, such as the first digits of a code sent while it was typed;
and the value of a field nothing marks as a credential. Masking is data minimisation, not a security boundary:
a capture is still a credential (see [SECURITY.md](../SECURITY.md)).

**After an update.** Masking changes what a capture holds by default: a login
request's body, which used to be recorded as sent, is masked. A profile that
recorded with an earlier version gets a one-time notice in the popup saying
so, until **OK** or **Settings** is clicked. With **Mask credentials** off,
values are recorded as they were sent, as before. The setting is fixed for a
capture when it starts, and its [policy](#the-policy) says whether credentials
were masked. A capture begun by an earlier version and resumed after the
update masks from then on, and a policy pinned for it says they were not
masked.

## Reliability

- **Store before send.** Each completed entry, and each event, is written to
  IndexedDB and is deleted only after the server acknowledges the chunk that
  contains it, and a body kept as a blob is written with the first entry
  that refers to it, and uploaded before the first chunk that does (see
  [Bodies stored once](#bodies-stored-once)). A
  failed upload is retried with the same sequence number and the same
  entries, which are fixed before the chunk is first sent, also across a
  service worker restart, and the server replaces the chunk, so retries do not
  duplicate entries. A chunk refused as too large (`413`) is the exception:
  the server stored none of it, so the retry under its sequence number takes
  a smaller batch, or the entry cut down to fit and what fits after it (see
  below).
- **A write that fails.** A write to IndexedDB that Chrome fails, as when
  the disk is full, wrote nothing, and is tried again, up to three tries in
  all, a moment apart; while the failure lasts, the writes after it get one
  try each, so that they do not queue up behind the waits. One that fails on
  every try loses only what it was for, and recording goes on: an entry
  whose blob could not be written is kept without that body (`_bodySkipped:
  "write-failed"`), which no snapshot then names; any other request, and a
  page or an event, is not kept, a snapshot or a screenshot with its blobs,
  which it means nothing without. The popup says how many of the capture's
  requests, bodies, pages and events this browser could not keep, and what
  failed them, and the service worker's console logs each.
- **Chunked upload.** Entries are uploaded in gzip-compressed batches while
  recording (every 150 requests, 1.5 MB or 30 seconds, whichever comes first;
  with page activity going to the server, also every 200 events, or 10 seconds
  after the first event waiting). A chunk carries at most 500 events, which
  take at most half of it while requests wait. The extension reads the
  server's chunk size limit before the first upload and halves its batch size
  when the server, or a proxy in front of it, responds with `413`. A batch is
  measured as the server measures a chunk, in bytes of its uncompressed JSON,
  page details included. An entry goes with the page details and events
  waiting only when it fits beside them, and otherwise alone, so that they
  never cost it its body: they go in the next chunk. An entry too large to
  upload even on its own is cut down to the size the server reports it
  accepts, rather than holding up the entries recorded after it: it is sent
  without its bodies and, for a WebSocket, without the frames that do not fit
  (`_webSocketMessagesDropped`). Its size is measured before it is sent,
  against the limit the handshake or a `413` since gave, so that no upload has
  to be refused first, and its bodies are marked `_bodySkipped:
  "too-large-for-server"`. An entry refused all the same, by a server whose
  limit went down or by a proxy in front of it with a smaller one, is cut
  after the `413` as before, its bodies marked `"too-large"`. An outline, up
  to 262,144 bytes, larger than a chunk may be on its own is cut down the
  same way, before it is sent or after a `413`, its last nodes left out and
  marked `truncated: "bytes"`, and a snapshot whose resource map does not
  fit gives up its last resources, each counted in `missing`; page details
  go beside an event only when they fit.
- **Timeouts.** A request the server does not answer is given up: the
  handshake and the project list after 10 seconds, an upload after 30 seconds
  plus the time its body takes to send at 256 kbit/s. Uploads given up on are
  sent again later, like those that fail: a chunk until the server
  acknowledges it, nothing deleted, and a capture's start before each upload
  until the server acknowledges that. A request still being sent cannot be
  told from one the server does not answer, so each chunk given up on halves
  the speed reckoned with for that server, down to 32 kbit/s: on a slower
  connection a large chunk is uploaded on a later attempt. Nothing of a
  capture, its start included, is sent before the server has answered the
  handshake, which is asked again before each upload until it does: the start
  carries the capture's policy only to a server that keeps it, and chunks are
  sized to what the server accepts. A server that answers without saying, as
  one that does not implement the handshake does with a `404`, has answered,
  and offers nothing; a network error, a timeout, a `5xx` or a `429` is no
  answer. A capture whose handshake went unanswered at Start has no link to
  the server's web UI. The project list is fetched again the next time the popup opens. Stop
  detaches the tabs without waiting for the server, even while Start is still
  waiting for it.
- **Service worker lifetime.** Chrome stops idle extension service workers. An
  offscreen document keeps the worker alive while recording, and while what
  a stopped capture left is being uploaded, whichever capture that is: it is
  closed only once nothing is recording or being uploaded. If the worker is
  stopped anyway, it resumes the capture when it restarts, with the settings
  it started with. Chrome keeps the extension's debugger sessions through the
  restart, so the tabs already being recorded carry on and the rest are
  attached again. A worker stopped while uploading after Stop goes on with
  the upload when it restarts, and attaches nothing; one stopped while Stop
  was detaching the tabs finishes that Stop.
- **Stop in two phases.** Stop detaches the tabs and queues what was recorded
  within the popup's request, and answers. The upload of what is left, and
  the capture's `finish`, run afterwards, so that no single event of the
  service worker runs long: Chrome ends a worker whose event runs for more
  than five minutes, which a long queue against a slow server could take.
- **Save .har from parts.** The file is put together in the extension's
  offscreen document, an entry at a time from the queue, its bodies kept as
  blobs put back as they are stored, as a Blob that
  Chrome's downloads read through an object URL, so that what a capture
  holds in this browser is never held as one string: Chrome holds a string
  of at most about 512 MiB, and a capture with bodies of up to 32 MiB can
  hold more. Release 1.0.1 made the file one string, and handed it over as a
  data URL in base64. The document stays open until the download is done,
  also across a restart of the service worker while the Save As dialog is
  open: the downloads under way are kept in the extension's session
  storage, and the next worker holds each that Chrome is still reading.

## Permissions

| Permission | Use |
|---|---|
| `debugger` | Attach to tabs and read network events through the DevTools protocol |
| `scripting` | Run the [page agent](#the-page-agent) in the pages recorded, with Actions or Outlines on. It adds no warning to installing the extension beyond the host access below |
| `tabs` | Discover tabs to attach to |
| `storage` | Settings and capture state |
| `alarms` | Periodic upload of pending entries |
| `offscreen` | Keep the service worker alive while recording, and while uploading after Stop; make the file **Save .har** downloads |
| `downloads` | **Save .har** |
| `unlimitedStorage` | Keep what waits to upload, and what a capture recorded with uploading off holds, in the extension's IndexedDB without Chrome's quota refusing it or evicting it when the disk fills: the bodies of a capture kept as blobs, up to 1 GiB, a capture's entries with bodies of up to 32 MiB inline. Chrome shows no warning for it when the extension is installed |
| Host access to all URLs | Upload to the configured server and record any site |

## Limitations

- `chrome://` pages, the Chrome Web Store and other extensions' pages cannot be
  recorded, because Chrome does not let an extension debug them. Chrome can
  refuse other tabs too; the popup reports how many tabs could not be attached
  (up to ten), with Chrome's reason on hover. Having DevTools open on a tab
  does not prevent recording it.
- Cancelling the "started debugging this browser" banner stops recording the
  tabs it detaches until the next capture.
- A tab whose page shows a dialog, such as `alert()` or a prompt to leave the
  page, when recording starts is recorded from when the dialog is closed:
  Chrome answers nothing on that tab until then.
- A page that gains another extension's frame, as password managers and
  similar extensions add, stops being recorded: Chrome detaches the recorder
  and refuses to attach to the page while the frame is there. The popup lists
  the tab with Chrome's reason, and the tab is recorded again once it
  navigates to a page without such a frame.
- The first requests of a tab opened while recording, usually its document,
  can be missed. Chrome gives an extension no way to hold a new tab's first
  navigation until it is attached, and a tab opened by a link or by
  `window.open()`, or a new tab page the user types an address into, can
  start loading before the attach completes. Later requests are recorded;
  reload the tab to record its first load. A tab created at
  `about:blank` and navigated afterwards, as automation tools open a new
  page, is attached before it navigates.
- Chrome may discard a response body under memory pressure before it can be
  read. The entry is kept and marked `_bodyUnavailable`. So is one whose body
  was still being read five seconds after **Stop recording** was clicked.
- The extension holds at most 128 MiB of response bodies at once, from when
  it asks Chrome for a body until the entry is stored, so that a page that
  loads many large bodies together, as under No limit, cannot exhaust the
  service worker's memory. A body that does not fit beside those being read
  waits for them, and is marked `_bodyUnavailable` when Chrome has
  discarded it by then. A body whose length Chrome did not report before it
  is read, as one served from the cache, is counted as large as the largest
  body kept until it is read. Chrome does not answer a tab's body reads
  while its page shows a dialog or is stuck in a script: after 5 seconds
  their room is given back, so that other tabs' bodies are read meanwhile,
  and that tab reads no more until they answer; its late bodies are still
  kept, and counted once they come. Such a read also asks the tab a
  question no page has an answer for, which Chrome answers at once unless
  the page is stuck: a tab that answers it while the read does not has had
  that read's answer lost, and reads on, the body asked for once more. A
  body larger than 128 MiB is not kept anyway: Chrome keeps at most 32 MiB
  of one.
- A request body of 32 MiB or more is not kept, whatever the settings. Chrome
  hands a request body over with its request up to 1,000,000 bytes (the
  policy's `maxPostBytes`, as in release 1.0), and a larger one once the
  request is done, which Chrome 156 does up to just under 32 MiB. A form
  submission's body comes with its request whatever its size, and is kept
  whole.
- The request body of a form submission is recorded without the contents of
  the files it uploads: Chrome reports the body with each file's part empty.
  A file a page uploads with `fetch()` is recorded.
- Chrome reports no close for a WebSocket still open when its page navigates
  away or reloads, so the socket's last segment is filed at **Stop
  recording**, with a duration that runs until then.
- The document of an out-of-process frame and the script of a dedicated
  worker are filed at **Stop recording** with the `_error` `still in flight
  when the recording stopped`: the frame's document without its body, the
  worker's script without its response. Chrome reports such a request
  starting on the session of the page that loads it, and the rest of it on
  the frame's or the worker's own session, which the recorder does not join
  (seen in Chrome 155). Should the extension's service worker restart before
  Stop, such a request is not recorded at all. What the frame or the worker
  requests afterwards is recorded as usual.
- A WebSocket frame larger than 65,536 bytes, or 1 MiB with every body kept
  with no limit, is clipped to them, and marked `_truncated`.
- An event stream a page reads with `fetch()` rather than `EventSource` is a
  request as any other, filed when it ends, with its body: Chrome reports
  messages one by one only for an `EventSource`.
- The frames of a WebSocket, and the messages of an `EventSource`, that have
  not gone out in a segment yet, at most 10 seconds of them, are lost when
  the extension's service worker restarts, and so is the rest of a channel
  open across the restart: Chrome does not say again which channel its
  frames belong to.
- Chrome does not prerender pages in a tab that is being recorded. While an
  extension debugs a tab, Chrome turns down the prerenders its speculation
  rules ask for, as "disabled by DevTools", and loads such a page only when it
  is navigated to, as an ordinary navigation (seen in Chrome 155). Recording
  therefore changes how such a page loads: a capture shows its requests at
  that navigation rather than ahead of it. The `navigate` event a prerendered
  page would get when shown follows Chrome's protocol as documented, and has
  not been seen in a recording.
- A tab a page opens with `window.open()` is created with no URL, and its
  first page can load before it is attached: its `tab` event then has no URL
  (its closing has the URL it showed), and that first navigation is not
  recorded.
- A navigation's title is the tab's title once the page's head has been read,
  or 3 seconds after the navigation, and a route change's a second after it;
  a page that sets its title later is recorded with the earlier one. A
  capture's page is titled once, at `DOMContentLoaded`, and keeps its URL as
  its title when the tab shows another document by then, or does not say.
- The page agent cannot run where Chrome lets no extension script run: the
  Chrome Web Store, other extensions' pages, error pages. Actions there are
  not recorded; navigations and dialogs, which the debugger reports, are.
- A frame's agent arms when the frame is first used, so a frame's first
  action is recorded once the extension has answered, a few milliseconds
  later; a top frame's agent arms as its page starts loading, and an action
  before the extension answers, as during a slow service worker start, is
  not recorded.
- An action names the frame it happened in when exactly one frame of the
  tab shows that frame's URL; for one of two frames showing the same URL, as
  two ad frames may, `frame` is left out and the action is the tab's.
- A click inside a closed shadow root is described by the element at the
  pointer, and a key there by the element with the focus; when neither can
  be found, by the shadow root's host.
- A scroll a page makes itself, as `scrollTo()` does, is recorded as one a
  person made: Chrome reports both alike.
- A value the page changes before it sends it, beyond its letter case, its
  spaces at either end and the separators of a number (a value hashed,
  encrypted, reformatted as a date, or put together with others in one
  string), is not linked to the request. Nor is one sent in a request
  header, or by a request of another tab. A request that sends a value
  the page also had from elsewhere is linked all the same. Value links do
  not cross a service worker restart: a value committed before it is not
  linked to a request after it.
- An outline enters a closed shadow root only on a custom element, where
  pages put them, as a descriptor does: one attached to a built-in element,
  such as a `<div>`, is left out. Waiting for a page to settle, the agent
  watches the document, not its shadow roots: a page that changes only
  inside a shadow root settles at once, and its outline is taken half a
  second after what it followed. A form-associated custom element's value,
  which the page's script keeps, cannot be read, and a canvas, an image or a
  video says nothing in an outline.
- A field is masked as a credential only when something says it is one: its
  type, its `autocomplete`, the words of its name, id or label, split boxes,
  or a card number typed into it. A page that gives a PIN field the name
  `code` and no label records the PIN as typed. A value a page sends while
  it is typed, such as the first digits of a code, is not masked in the
  request: only a field's latest value and its committed one are used.
- An HTML5 drag from one frame to another, or to another window, is not
  recorded: each frame sees only half of it. A pointer drag in a page that
  moves the dragged element under the pointer ends on that element, and is
  not recorded either when that is where it began.
- A snapshot shows the page as its rules were when it was taken, not as
  every detail of it was: rules Chrome could not parse are not in its
  stylesheet rules, so not in the snapshot; a change a script made in place
  to a rule's style, rather than by adding or removing rules, is not seen,
  nor any change to a linked stylesheet before the agent first saw it;
  fonts a page loads with the FontFace API, `CSS.registerProperty`, the top
  layer of a modal or a popover shown by script, `:state()`, `:hover` and
  `:focus`, and where elements inside the page were scrolled to (they say
  it, in `data-nc-scroll`, but do not open there) are lost; rows past a long
  run's first 100 are left out. A stylesheet of another origin whose rules
  the extension cannot read stays a link to its captured body. The
  stylesheets, fonts and images a page loaded before a worker restart are
  in its later snapshots' resource maps only by the URLs their documents
  name: an @import or a font only a stylesheet names is missing, and a
  stylesheet a redirect moved, once a script changed it, has its own URLs
  resolved against the URL the page linked. A closed
  shadow root is entered only on a custom element or an element a shadow
  root can be attached to. A page in quirks mode is written without a
  doctype, which would lay it out otherwise.
- A snapshot of a tab open when recording started, whose stylesheets and
  images loaded before the debugger attached, names resources the capture
  has no body for (`missing`): **Reload open tabs at Start** loads them
  again. How a tab's current page was reached is read from Chrome's
  navigation history, which says how (typed, a link, a form, a reload) but
  not with which method: only a page reached by typing, a bookmark, a
  search or a link is reloaded, without the cache; any other, a page a form
  submitted or one the person reloaded since among them, is loaded again at
  its URL, never sent again, as DevTools' reload would send a POST again
  with no prompt. Such a page is loaded with the cache, so a stylesheet or
  an image served from Chrome's memory cache may still have no body.
- A canvas the page drew from another origin's image cannot be read
  (`data-nc-canvas="tainted"`), and is empty in the snapshot; one larger
  than the 16 megapixels a snapshot encodes in all is left so
  (`"skipped"`). A video or audio's media, which Chrome rarely hands over,
  is usually missing.
- Snapshots and screenshots stay out of **Save .har**: their events are in
  `log._events`, naming blobs that only the server keeps.
- Storage is read about once a second, not as it is written: a key
  written several times between two reads is recorded as its last value,
  and one written and removed between them not at all. A frame's own
  storage, as a payment form's of another origin, is read once its agent
  is armed, which for a frame inside the page is once a person has acted
  in it. Chrome refuses an extension's debugger the DOMStorage and
  IndexedDB domains, which would report each write: `'DOMStorage.enable'
  wasn't found`.
- The cookies of a WebSocket's handshake are recorded as its headers give
  them, without the attributes Storage adds to other requests' cookies.
- **Console** records the browser's own messages only. Chrome 156 logs a
  page's `console` calls and uncaught errors only to its Runtime domain,
  never enabled (see [What is never recorded](#what-is-never-recorded)).
- Only Chromium-based browsers are supported, from version 125.

## Source layout

| File | Responsibility |
|---|---|
| `background.js` | Capture lifecycle, tab attachment, upload scheduling |
| `capture.js` | Converts DevTools protocol events to HAR entries |
| `page.js` | Converts DevTools protocol events and tab events to page activity events (`navigate`, `tab`, `dialog`), and records `session`, `gap` and `mark`; checks what the page agent reports, and makes its events (`click`, `submit`, `key`, `scroll`, `input`, `file`, `drag`, `outline`); keeps the live values of the fields being edited, in memory only, for the capture to mask with and for value links |
| `title.js` | A document's title as a tab shows it: whether it has one of its own, or is its URL as Chrome shows URLs, and the title masked as a URL is. Pure, shared by `capture.js` and `page.js` |
| `links.js` | Value links: reads what each request and frame sends, compares it with what was committed, and makes `link` events. Pure, in memory only |
| `page/describe.js` | The page agent's target descriptors, and which fields hold credentials, split boxes among them: a classic script in the agent's isolated world, which defines `globalThis.netcaptureDescribe` |
| `page/outline.js` | Outlines: a frame's visible structure, its landmarks, headings, forms, controls with their values masked, dialogs, live regions and the first rows and items of its tables and lists, within budgets of elements, nodes, bytes and time. A classic script in the agent's isolated world, which defines `globalThis.netcaptureOutline` |
| `page/snapshot.js` | Snapshots: a frame's document serialized as HTML no script can run in (`snapshot/1`), its resources in the reversible `../w/` layout, its sheets from the CSSOM and cached per capture, its shadow roots declarative, its fields masked, its frames placeholders by index, within budgets of elements, characters and time; and its canvases encoded after. A classic script in the agent's isolated world, which defines `globalThis.netcaptureSnapshot` |
| `page/agent.js` | The page agent: arming, the listeners, what is typed and when it is committed, live values, when to take an outline and ask for a snapshot, the survey of its frames and its snapshot for the service worker, when to read storage, and the port to it. A classic script run after `mask.js`, `page/describe.js`, `page/outline.js`, `page/snapshot.js` and `page/storage.js` |
| `activity.js` | The background stream: the browser's log messages, the storage and schemas the page agent reads, as `log`, `storage` and `idb` events, masked, with their caps and the gaps they leave. Pure |
| `page/storage.js` | Web Storage and IndexedDB schemas as the page agent reads them: an area's keys and values, what changed since the last read, and each database's stores, indexes and record counts. A classic script in the agent's isolated world, which defines `globalThis.netcaptureStorage` |
| `snapshots.js` | Snapshots and screenshots as the service worker records them: which frames a snapshot takes in, their documents stitched by index paths, the assets map and each snapshot's resource map, the screenshot asked of Chrome, and when each is taken, put off or skipped. Pure |
| `mask.js` | Credential masking: the rules, the live-value rule, `maskUrl()` and the body masker. A classic script that defines `globalThis.netcaptureMask`: the worker imports it, through `capture.js`, the page agent loads it first, and the tests load it through `node:vm` |
| `cdp.js` | `chrome.debugger` as promises; `sendCommandWithin()` gives up a command the page does not answer in time, as every command the page recorder sends |
| `batch.js` | What goes into one chunk, measured as the server measures it |
| `blobs.js` | Bodies stored once: which bodies become blobs, their digests, a blob op measured as the server measures it, references, and what to ask with `have` and what to upload. Pure |
| `store.js` | IndexedDB queue of entries, pages, events and blobs awaiting upload, kept per capture, and the assets map of a capture that records snapshots |
| `upload.js` | Protocol client: handshake, compression, upload, `have` and `blob` |
| `config.js` | Settings, defaults and project list |
| `policy.js` | What a capture records: the presets, the recording choice kept in Settings and its migration, and the policy pinned at Start. Pure, so the popup, Settings, the service worker and the CLI share it |
| `record-controls.js` | The Record, Bodies, Cap, Actions, Outlines, Page snapshots, Screenshots, Console, Storage and Reload open tabs at Start controls the popup and Settings share |
| `baked.js` | Default server address. Empty in source; set in a server download |
| `popup.*`, `options.*` | User interface |
| `offscreen.*` | Keeps the service worker alive while recording, and while uploading after Stop; answers **Save .har** with the file `har-export.js` makes |
| `har-export.js` | **Save .har**: the HAR of what a capture holds in this browser, made as a Blob from parts, in the offscreen document |
| `tests/` | Unit tests (`npm test`) |
