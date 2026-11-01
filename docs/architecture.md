# Architecture

Proposed changes to this architecture are described in [design documents](design/README.md).

## Components

```
Chrome extension ──(POST /api/ingest)──▶ Server ──▶ Storage (directory or Vercel Blob)
                                           ▲
CLI, web UI ──(GET /api/captures…)─────────┘
```

| Component | Location | Description |
|---|---|---|
| Extension | `extension/` | Manifest V3 extension. Plain ES modules, no build step. |
| Server | `app/`, `lib/` | Next.js application (App Router, Node.js runtime). |
| Web UI | `app/page.tsx`, `app/captures/` | Extension download page, and pages for browsing captures. A capture's view (`capture.tsx`) has a Snapshots tab (`snapshots.tsx`) for a capture that recorded snapshots, which lists them, shows each in the [snapshot viewer](#snapshot-viewer) and saves each as the folder `netcapture snapshot` writes, zipped (`snapshot-view.ts`, with `cli/lib/snapshot-folder.mjs` and `cli/lib/zip-store.mjs`); a Timeline (`timeline.tsx`), the lines `netcapture timeline` prints, read by `cli/timeline.mjs`, with a panel for each event, and its Requests, a live channel's entries as one, joined by `cli/lib/normalise.mjs`, on a server whose index rows carry the `events` feature's joins; what it reads of them is in `timeline-view.ts`, apart from how it is drawn, and what the entry panel reads of a request and draws, bounded whatever the request holds, in `entry-view.ts`. Everything from a capture is rendered as React text. |
| CLI | `cli/netcapture.mjs`, `cli/commands/`, `cli/lib/` | A directory of dependency-free Node.js modules, run from a clone or through `npm link`, not a single file to copy. `cli/netcapture.mjs` reads the command line and runs a command of `cli/commands/`. `cli/lib/` holds what the commands share: the command line (`args.mjs`), where the server and the secret come from (`config.mjs`), the server client (`client.mjs`), how sizes print (`format.mjs`), how page activity prints (`events.mjs`) and the value links by request (`fields.mjs`), and the shared reader of entries (`normalise.mjs`: a live channel's segments joined, a revalidated `304` read as a `200`), which `entry` reads a live channel through, and a script a downloaded HAR; the other commands print entries as stored. `cli/timeline.mjs` reads a capture's events and requests into one list in time, each request under the action of its tab it started after, scored, labelled and folded, for `timeline`, and for the web UI to order, nest and label as the CLI does. Each module of `cli/lib/`, and `cli/timeline.mjs`, has a hand-written `.d.mts` beside it, for the web UI to import it from TypeScript. The CLI also imports the extension's `policy.js`, which defines the policy it prints, through `cli/lib/policy.mjs`, as the web UI does. The reports (`endpoints`, `endpoint`, `channels`, `screens`, `screen`, `coverage`, `export --format openapi`, `cache`; `cli/commands/reports.mjs`) are computed by the modules of `cli/inventory/` ([docs/export.md](export.md)): the reader (`reader.mjs`) reads a project's captures through the chunk views, or a HAR a piece at a time through the splitter (`har-split.mjs`), and keeps each chunk's digest (`digest.mjs`: facts only, masked by `mask.mjs` with the extension's `mask.js`) in a local cache (`cache.mjs`); the merge (`merge.mjs`) templates paths (`templates.mjs`, with `rules.mjs`), merges the shapes of bodies (`shapes.mjs`) and gives the `netcapture-inventory/1` document, which `text.mjs` prints and `openapi.mjs` writes as OpenAPI; `html.mjs` is a linear tokenizer of the tags data flows read, and of what a page offers, its forms, links, clickable controls and URL attributes, with the attributes frameworks give them read from a data table, `conventions.json`; the screens (`screens.mjs`) are the pages a person saw, each chunk's digest holding what its top-level documents and outlines offered and what navigations, clicks and submits did there, merged by the templates of their documents and their hash routes and the query parameters that route them; and their coverage (`coverage.mjs`) is what the screens offered and the captures never did. `export --format wacz` (`cli/commands/wacz.mjs`) reads one capture through the same reader, which gives its pages, entries and events as they are, and writes it with `cli/wacz.mjs`: its own ZIP writer and CRC-32, WARC records of each entry as the shared reader reads it, the CDXJ index with the lookup keys of a POST or a PUT, the pages, the records of WebSockets' frames, DOM snapshots and thumbnails, whose blobs it reads with `view=blob`, and the datapackage ([WACZ](export.md#wacz)); `test/replay/replaywebpage.mjs` opens one in ReplayWeb.page, a CI job's, which downloads it as it runs. `export --format bundle` (`cli/commands/bundle.mjs`) writes a project's reports, a folder a screen with its snapshot, screenshot and outline, and the scripts, stylesheets and assets its captures stored, in one folder ([Bundle](export.md#bundle)); the screens read a DOM snapshot's document, put back from its blob by the reader, as page HTML, and `coverage --resources` says what snapshots named and no capture stored. `gc` (`cli/commands/gc.mjs`) walks a project's blobs and references on a server with the blobs feature, joins them, and says what it found, or sweeps them. `snapshot` and `screenshot` (`cli/commands/snapshot.mjs`) write a snapshot event as a folder that opens from disk, built by `cli/lib/snapshot-folder.mjs` with the stylesheet rewriter `cli/lib/css-urls.mjs`, and what it names that its capture did not store looked up in the project's other captures through the reports' cache, whose digests name their stored assets, and a screenshot as its WebP file. |
| Conformance suite | `cli/verify.mjs` | Tests a running server against the [protocol](protocol.md). |
| Reference server | `reference-server/server.mjs` | Single-file protocol implementation on `node:http`. |

## Recording

1. On Start, the service worker asks the server what it accepts and offers,
   and meanwhile attaches the Chrome debugger to the selected tabs and
   enables auto-attach for child targets (iframes and workers). Once the
   server has answered, or failed to, it pins the capture's policy: what the
   capture records, resolved from the record in Settings (`policy.js`), and
   what the server offered. Uploads wait for it, and the capture's `start`
   carries it to a server that keeps it.
   Popups and tabs a page opens do not come through auto-attach: they are
   tabs of their own, attached from `tabs.onCreated`, and only when every tab
   is recorded. A tab showing the server the capture uploads to is not
   attached, and one that goes there is let go.
2. `capture.js` correlates `Network.*` events per request id, merges the
   `ExtraInfo` events that carry wire-level headers, fetches response bodies,
   and produces one HAR entry per completed request. A WebSocket is filed as
   it happens: a handshake entry, then segments of its frames
   ([Live channels](extension.md#live-channels)). It keeps track of the
   auto-attached targets, so that a request names the out-of-process frame or
   worker that made it, and asks a session it did not see attach what it is,
   as after a service worker restart. It leaves out every
   request on the server's origin and redacts the `x-netcapture-secret`
   header (see [What is never recorded](extension.md#what-is-never-recorded)).
   Unless **Mask credentials** is off, `mask.js` masks each entry before it
   leaves `capture.js`, and each WebSocket frame a page sends before it is
   kept (see [Credential masking](extension.md#credential-masking)).
   With **Actions** on, `page.js` turns the same debugger events, and the
   tab events, into page activity: navigations, tabs, dialogs, and the
   session, gap and mark events around them
   ([docs/events.md](events.md)). It reads titles through `chrome.tabs`,
   asks `capture.js` for the request a navigation loaded and the page it
   opened, and masks URLs as `capture.js` does. The page agent
   (`page/agent.js`, `page/describe.js` and `page/outline.js`), a content
   script registered while such a capture records, runs in an isolated
   world in every frame of the pages on the capture's sites, and sends the
   clicks, submits, keys, scrolls, typed values, files and drags a person
   makes to the service worker over a port, a credential's value masked;
   `page.js` checks them and makes their events
   ([The page agent](extension.md#the-page-agent)). With **Outlines** on,
   the agent also outlines its frame (`page/outline.js`) once the page has
   settled after a load, an action, a route change or Snapshot now, and at
   Stop, and `page.js` checks and records each as an `outline` event, or as
   the same as the one before. With **Page snapshots** on, a top frame's
   agent also asks for a snapshot once its page settles after a load, a
   route change or an action that changed what it shows, and the snapshot
   recorder (`snapshots.js`, its Chrome side in `background.js`) takes it
   through `chrome.scripting`: it surveys the tab's frames, has each chosen
   frame serialize its own document (`page/snapshot.js`), stitches them by
   their index paths, builds the resource map from the assets map of what
   the capture stored, and records one `snapshot` event, whose documents
   and parts are blobs; with **Screenshots** on, a `screenshot` follows,
   the debugger's WebP. The agent also sends
   the values of the fields being edited, which `page.js` keeps in memory
   only and `capture.js` masks every request with, whatever name a request
   sends them under. The debugger can report a request before the port
   delivers the value it carries, so a request, a frame a page sent, a
   navigation and a tab opened are masked once the agents have answered a
   sync, which each port delivers after every value sent before it: those
   of every tab, and first those on their way to being armed. `links.js`
   compares what was committed with what each request, and each WebSocket
   frame a page sends, carries, just before `capture.js` masks them, and
   records where each value went as `link` events
   ([Value links](extension.md#value-links)). With **Console** and
   **Storage** on, `activity.js` records what a page leaves behind it: the
   browser's warnings and errors, which the debugger's Log domain reports,
   and the page's Web Storage and database schemas, which the agent reads
   from its isolated world (`page/storage.js`), since Chrome refuses an
   extension's debugger the DOMStorage and IndexedDB domains; as `log`,
   `storage` and `idb` events, masked as requests are. With Storage on,
   `capture.js` adds to each entry's cookies what Chrome reports of them
   ([Browser messages and storage](extension.md#browser-messages-and-storage)).
3. Each entry, and each event, is written to IndexedDB (`store.js`), labelled
   with its capture. Each capture has a record there of the server and project
   its chunks go to, and of the last sequence number the server acknowledged.
   For a capture that keeps every body with no limit, to a server with the
   `blobs` feature, each body of 64 KiB or more is hashed (`blobs.js`) and
   written beside its entry as a blob, which the entry refers to
   ([Bodies stored once](extension.md#bodies-stored-once)).
4. The flush loop picks a batch from IndexedDB for the next sequence number,
   measured in bytes as the server counts them, and pins it in the capture's
   record before sending it as a chunk. A batch carries events only for a
   server that lists the `events` feature and counts them in its reply;
   otherwise they stay in IndexedDB, for **Save .har**. The blobs a batch
   refers to go first: `have`, then the upload of those the project lacks.
   It deletes the batch
   only after the server responds with `200`, in the same transaction that
   records the sequence number as used. A failed upload, or one the server
   does not answer in time, leaves the batch in place and pinned, and the
   retry sends the same entries and pages with the same sequence number.
5. Stop runs in two phases, so that no event of the service worker runs
   long. In the first, inside the popup's message, response bodies still
   being read get up to five seconds to arrive before the debugger detaches,
   what is still held is queued, the capture is marked stopped, and Stop
   answers. A Start or resume still waiting for the server, or for a tab that
   does not answer, does not hold Stop up. The second, the drain, uploads what
   is left from the flush alarm, under the offscreen keepalive, starting at
   once, and sends `finish` once it is all uploaded. What cannot be uploaded
   yet stays queued for that capture: the drain tries again later, less often
   after each failure, and Push now at once, while the next capture records.
   A worker restarted during the drain picks it up from the queue and never
   attaches a tab; one restarted during the first phase finishes it, rather
   than resuming the capture.

The capture's project, settings, policy and current sequence number are
persisted, so a service worker restart resumes the same capture with the same
settings and
without reusing sequence numbers. Page ids carry a tag drawn by each worker, so
pages recorded after a restart do not replace earlier pages with the same
number.

## Server

Route handlers are thin. They authenticate, validate names, and call the
storage interface:

| Route | File |
|---|---|
| `/api/ingest` | `app/api/ingest/route.ts` |
| `/api/captures` | `app/api/captures/route.ts` |
| `/api/captures/{id}` | `app/api/captures/[id]/route.ts` |
| `/api/reveal` | `app/api/reveal/route.ts` (not part of the protocol) |
| `/netcapture-extension.zip` | `app/netcapture-extension.zip/route.ts` |
| `/view-token`, `/view/{token}/…` | `app/view-token/route.ts`, `app/view/[[...path]]/route.ts` (not part of the protocol; see [Snapshot viewer](#snapshot-viewer)) |

Shared constants are in `lib/protocol.ts`, authentication in `lib/auth.ts`,
the optional protocol features the server implements and advertises
(`NETCAPTURE_FEATURES`, which lists `blobs` only when named) in
`lib/features.ts`, what the `blobs` feature accepts, a `have`'s digests,
a `blob` checked against its digest before it is stored, and a chunk's
references, in `lib/blobs.ts`, what its reads do with a blob's content,
an entry's body put back as the blob is read and a blob's text searched, in
`lib/rehydrate.ts`, and its report and sweep in `lib/sweep.ts`: a walk of
bounded pages that a client joins, and removals of the blobs it names, each of
which reads a mark that every operation that can add a reference removes, so that
nothing is removed once the project has been written.

**Security headers.** Every response carries
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a
Content-Security-Policy (`lib/security-headers.mjs`). `next.config.mjs` gives
every route the first two, and what is not a page the policy of a response
that is not one, which lets nothing run, load or frame it, or, for a
blob's bytes (`view=blob` in the query), the same in a sandbox. Next.js sends
these in place of a header of the same name that a route sets. `proxy.ts`, in
front of the pages only, gives a page one whose scripts must carry a nonce
drawn for that response, which Next.js puts on every script it renders, so
that no other inline script runs; the page loads and connects only to this
server, and nothing frames it (`frame-ancestors 'none'`). What
`next.config.mjs` counts as not a page is what the proxy's matcher leaves
out, so that no response has two policies: a platform that sent both would
have the browser enforce them together, and the page's scripts would not run.
Every page is rendered for its request (`dynamic = 'force-dynamic'` in
`app/layout.tsx`), a 404 included, so that its scripts carry the nonce. The
proxy is never in front of the API: Next.js buffers the body of a request a
proxy sees, and only up to 10 MB.

**Reading.** The index, entry and search views read a capture's chunks in
order with a bounded number of concurrent reads (`readInOrder` in
`lib/storage/shared.ts`), and `view=events` reads its events the same way.
The index, search and events views write each chunk's rows into the response
as it is read, and the HAR download concatenates the stored chunk text, then
the stored events text, without parsing it. While the server offers blobs, a
chunk that names a `_blob` is parsed instead, and the download and
`view=entry` write each body a blob holds as the blob is read
(`lib/rehydrate.ts`), the download opening the blobs of the next few entries
(`BLOBS_AHEAD`) while it writes one, so that their round trips to the
storage overlap rather than add up; `view=blob` streams a blob's bytes. Each of these is a stream whose next part is
produced only once the client has taken the last, so memory use depends
neither on the capture's size nor on how fast the client reads. A chunk, an
events file or a blob that cannot be read breaks the stream off, so that the
client sees an error rather than a capture that only looks complete; `view=entry` opens its blobs before it answers, and answers such a failure with an error status instead.

**Extension download.** The archive is built on request from `extension/`. The
server's public address is written into `baked.js` inside the archive, taken
from `NETCAPTURE_PUBLIC_URL` or from the request's host and forwarding headers
(`lib/extension-zip.ts`).

### Snapshot viewer

The application shows a recorded page in the web UI without running it
(`lib/view.ts`, `lib/view-token.ts`, `app/captures/snapshots.tsx`). The
reference server has none; it stores snapshots, and `netcapture snapshot`
reads them from it as a folder.

- **The token.** The web UI asks `GET /view-token?project=&id=&seq=&event=`
  with the secret, `seq` and `event` from the event's row. The answer is a
  token, when it expires, the frames to show and the viewport. A token is
  `base64url(project|id|seq|event|exp) "." base64url(HMAC-SHA-256(K, payload)[0..16])`,
  with `K` an HKDF of the secret with the info `netcapture-view`: it holds
  nothing of the secret and needs no storage. It lasts 15 minutes, reads
  only, names one snapshot event, and a new secret refuses every token made
  under the old one. It is in the frame's URL because an iframe, and what
  loads in it, cannot send a header.
- **The routes.** `s/<hex>` is a document of the event, `b/<hex>.<ext>` one of
  its parts, a stylesheet or a canvas image, and
  `w/<scheme>/<host><path>` one of its resources, a real `?query` read as the
  `%3F` the layout writes. The first request for a token reads the one events
  file its seq names, and keeps what the event names in this instance's
  memory for a minute; every route then resolves through that alone,
  searching nothing. So a capture that is deleted, which takes its events files
  with it, stops being read: at once on the instance that deleted it, which
  forgets what it kept, and within that minute on another, where a read finds
  nothing. Blobs stay stored until a sweep, and nothing reaches them.
  What the event does not name is 404, and so is a resource of any type but a
  stylesheet's, an image's, a font's or a media file's. One that came with no
  type of its own is served as `application/octet-stream`, as fonts often do:
  a snapshot's map holds only what the page loaded as one of those. So a
  leaked token reads no API body, document or script. Each response is one
  blob read, which the browser keeps and no shared cache may, as its URL is
  a credential (`Cache-Control: private, max-age=900, immutable`).
- **What is served.** A document goes through `inertDocument()`, which
  renames the attribute of any `<meta http-equiv>` and live link a snapshot
  holds, read from every place a tag could start, as what comes before one
  cannot tell whether a browser reads it as a tag; a snapshot the extension
  wrote has none, so this stops a client that wrote its own, since no policy
  stops a navigation. A stylesheet of the map has its `url()` and
  `@import` rewritten into `w/` by `cli/lib/css-urls.mjs`, the module the
  folder uses, resolved against where it was served from. It reads by hand,
  in time linear in the sheet, as what a page writes runs on the server's one
  thread here, and a sheet past 5 MB is served as stored, which the policy
  keeps from loading what it names. All but a document are sent as
  attachments, which what loads them takes no notice of, as an image can be a
  document with links of its own: an SVG, or any type of `+xml`, opened by
  itself is saved, not shown.
- **What contains it.** Every response has `viewCsp()`
  (`lib/security-headers.mjs`), a `sandbox` whose sources are the token's own
  paths on the origin the request reached, `nosniff`, no Referer and no DNS
  prefetch, and no `frame-ancestors`, which a sandboxed parent's opaque origin
  would never match, so that stitched frames could not show. The web UI's
  `<iframe>` has an empty `sandbox` and `allow`. Neither the proxy nor
  `next.config.mjs` gives `/view` a policy of its own, and every path under
  it is the route's, so that no page is ever served there. Next.js does not
  bring some requests to the route: it redirects a path with `//` or a last
  `/`, which the resource layout writes for a query that holds a URL, so
  `layoutKey()` makes both forms one key and the request is found where it is
  sent, and it refuses another method, and a path it cannot decode with a
  `500`. None of those holds anything of a snapshot, or has the viewer's
  headers.
- **The view origin.** `NETCAPTURE_VIEW_ORIGIN` serves the viewer from a second
  hostname: `/view-token` gives URLs there, a page's `frame-src` names it and
  the handshake gives it as `viewOrigin`, which the extension adds to the
  origins it records nothing on.

## Storage

`lib/store.ts` selects a backend: the filesystem when `NETCAPTURE_DIR` is set,
otherwise Vercel Blob. Both implement `CaptureStore`
(`lib/storage/types.ts`) and use the layout described in the
[protocol reference](protocol.md#storage-layout): captures under
`captures/`, and the `blobs` feature's blobs beside them under `blobs/`.
While the server offers blobs, the ingest route asks the store to keep
chunks, events and blobs uploaded as text gzip-compressed; every read takes
an object in either form (`storedText` in `lib/storage/shared.ts`).

### Adding a storage backend

1. Implement the `CaptureStore` interface. `lib/storage/fs.ts` and
   `lib/storage/blob.ts` are complete examples.
2. Select it in `lib/store.ts`.
3. Run the conformance suite against a server using the new backend.

A backend must provide:

- replacement writes at `(project, id, seq)`, of a chunk's entries and pages,
  and of its events, which a seq sent again without events no longer has;
- for the `blobs` feature's refs, a write of each set of references a seq
  is sent with as an object of its own, which no later write of the seq
  replaces or removes, at the key `refsObject()` gives (`writeRefs`);
- blobs of a project, looked up by digest, written to their address only
  whole, and read back as the bytes uploaded (`missingBlobs`, `writeBlob`,
  `readBlob`; keys from `blobKey()`), a read through a cache allowed, since a
  blob never changes;
- a rate limit of the storage, on these writes, lookups and reads, thrown as
  `StorageBusy`, which the routes answer with `503` and `Retry-After` while
  they offer blobs, when it comes before their status: on every upload, and
  on `view=blob` and `view=entry`, which open their blobs before they answer.
  The download and `view=search&blobs=on` have sent their `200` when they
  read a blob, and a rate limit then breaks them off, as any failure of a
  streamed read does;
- for the blobs feature's report and sweep (`lib/sweep.ts`), a page of a
  project's blobs, or of every project's, and a page of the keys of its refs
  objects, each from one listing and a cursor, so that a page costs what it
  reads and not what the project holds (`blobPage`, `refsPage`), a read of a
  refs object that throws for one it cannot read or parse, through a cache
  allowed, since a refs object's key names its bytes (`readRefs`), a sweep's
  mark, stored, read past the cache and removed with one call and no read
  (`writeSweepMark`, `readSweepMark`, `clearSweep`), and the removal of blobs
  (`removeBlobs`);
- chunk and events listing in sequence order;
- reads that reflect completed writes immediately (disable caching);
- reads that tell an object that is not stored from one that could not be
  read, and throw for the second (`readChunk`, `readChunkText`, `readPages`,
  `readEvents`, `readEventsText`);
- writes that are never observable half-complete;
- storage paths and keys that stay inside the capture named: build them with
  `captureKey()` and `projectKey()`, which refuse a name that is not valid,
  and list a key, or read one that comes back from a caller, only when
  `isStorageKey()` accepts it.

Helpers for names and keys, paging, project summaries, page de-duplication and
the HAR header are in `lib/storage/shared.ts` and should be reused.

## Testing

| Command | Scope |
|---|---|
| `npm test` | Extension unit tests (event-to-HAR conversion, page activity from the same events, outlines as the service worker records them, value links from what was committed to what requests send, credential masking and its rules, project name handling, the presets, the recording record and its migration, the policy pinned at Start and its line, batch sizing, DevTools command time limits, upload queue and upload path, what the upload client sends for the server's features, which bodies become blobs, what is asked with `have` and uploaded before a chunk, the re-pin with bodies inline, the body budget, and snapshots and screenshots: which frames a snapshot takes in, its documents stitched by their paths, the assets map and each snapshot's resource map, when they are taken, put off and skipped, and their blobs in the queue and the upload), the storage backends' path and key checks, chunk listing and failed reads, the read route's streamed views when a storage read fails and when the client reads slowly, the feature switch and its defaults, the policy limit and the events count, what the blobs feature accepts and counts as a reference, blobs stored at their address in their form at rest and read back, what its reads put back of a blob's content, in whatever pieces it is read, and how they search it, the upload route on Vercel Blob with blobs off and listed, and the refs it keeps when two uploads of a seq overlap at any storage call, the read route's view=blob and bodies put back on Vercel Blob, the blob report and sweep on Vercel Blob, what a page and a sweep cost in storage calls, with a write landing before each storage call of a sweep and writes under way as it begins and checks, the security headers of every route, from the modules and from the built application, the web UI's calls to the API, what its capture view reads of a capture, its Snapshots tab included, and what its entry panel reads of a request and draws (`lib/tests`); a test of the address the reference server listens on, a concurrent-write test, of a chunk and, with the blobs feature, of a seq's references, an oversized-chunk test, a dot-only-name test, a test that a capture of more than 12,000 entries streams through the index and search and, with the events feature, as many events through `view=events` and the download's `_events`, and that a client that pauses holds the server's reads back, a test of every view of a capture with a chunk or an events file that cannot be read, a test that every view reads a capture whose files are stored gzipped, as they are, or some of each, and tests of the chunk views and of the policy, events and blobs features, the last of the uploads, their checks, where and in what form blobs are stored, written whole and per project, and the refs kept with each chunk, and a test of the reads of blobs, bodies put back in the download and `view=entry`, `view=blob`, a search with `blobs=on` and index rows, and a test of the blob report and sweep, the bounds of a page, every kind of write in every gap between the requests of a sweep, which tests the mark, a write held at the store while a whole sweep runs beside it, that a removal needs a whole walk, sweeps under load beside clients that upload, and an upload whose directories are removed while it makes them, as a sweep removes those it left empty, each of which starts the reference server on a free port of 127.0.0.1, with `--host`, the policy, events, blobs, blob-reads and blob-sweep tests also the application, when it is built, with `NETCAPTURE_FEATURES` settings (`reference-server/tests`); and tests of the conformance suite itself: that its "v1 clarifications" leave a server affected by dot-only names as it was, and which of its sections run, and fail, against which servers, that `import` sends a HAR's policy and its events only to a server that keeps them, and its large bodies as blobs to one with the blobs feature, inline whatever that server does not take, that `get` and then `import` keep a capture's events, what `index` and `list` print of a capture's policy, and how `events` and `event` print page activity, `fields` the value links by request and `outline` what the page showed, and the page at a moment, and refuse a server that does not keep it, and what every other command prints, and how it exits, for the scripts that read it, `gc` among them, how the shared reader normaliser joins live channels and reads revalidated responses, how the timeline lists each request under the action it started after, scores, labels and folds it, and chooses its lines, and that each `.d.mts` of `cli/lib` and `cli/timeline.mjs` declares what its module exports (`cli/tests`); and the reports' modules, on the shop walks the browser tests record (`cli/tests/fixtures/`): the HAR splitter, path templates and rules, shapes and what is masked of what they keep, the tag tokenizer on hostile input and what a page offers, chunk digests and the state and flow sources they carry from seq to seq, the merged inventory and how it prints, and the screens and their coverage from documents, outlines and events, as release 1.0.0 and other tools write them too (`cli/tests/inventory/`, `screens.test.mjs` for the screens), and the commands as the CLI runs them, through the chunk views, a HAR download, a local file and blob references read from their blobs with `view=blob`, checked against their digests, on a server with the blobs feature too, with the cache (`cli/tests/reports-command.test.mjs`); the snapshot folder and its ZIP, and the `snapshot` and `screenshot` commands against servers with the blobs feature and without (`cli/tests/snapshot-*.test.mjs`); and the WACZ export: CRC-32 vectors, the ZIP read back by a reader of the tests' own and by `unzip -t`, zip64 included, each index line's record, digests, the lookup keys by golden vectors from warcio.js and wabac.js, the pages, what is left out and why, secrets, the events filter, a compressed index (`cli/tests/wacz.test.mjs`), and the command through the chunk views, a HAR download, a local file and blob references read from their blobs (`cli/tests/wacz-command.test.mjs`) |
| `npm run typecheck` | TypeScript, strict mode, for `app/` and `lib/`, and for the declarations of `cli/lib/` and `cli/timeline.mjs` (`cli/tsconfig.json`) |
| `npm run verify -- <url>` | Protocol conformance against a running server |
| `npm run test:browser` | The extension in headless Chrome (`test/e2e/`), recording a local fixture site (`test/site/`) to the reference server: what a snapshot of a page holds, rule by rule in the agent's world, a walk of the fixture site with snapshots, screenshots and the reload at Start on, read back with `netcapture snapshot` and `screenshot` and in the web UI's Snapshots tab, its folder opened from disk, and what a snapshot costs on the fixture site's largest pages, the snapshot viewer with a recorded page, and with a snapshot written to do harm, which runs nothing and reaches nothing, the tokens it refuses and a second view origin nothing is recorded on, capture, upload and Stop, a capture read back through the chunk views, from servers with the blobs feature and without, a blob served with `view=blob`, which Chrome saves rather than shows, and bodies blobs hold in the web UI's entry panel, large bodies the extension stores once per project as blobs, against servers with the feature and without, and Save .har putting them back, what Network only records (the pages of tabs open at Start and documents' titles, text bodies, revalidated responses, WebSockets and server-sent events as handshake entries and segments), worker restarts, uploads that fail or are refused as too large, an upgrade from release 1.0.0, how tabs are attached, the server and its secret kept out of a capture, what to record chosen in the popup and Settings and pinned as the capture's policy, credentials typed into a page masked before anything is stored, page activity recorded with Actions on and read back, what is typed, chosen, picked, dropped and dragged, with credentials masked on screen and wherever the page sends them, which value typed went out in which request, and where, the Light preset chosen in the popup and its capture read back with `netcapture timeline` (where each request is listed and as what, polls folded, a route change that is no page load, sockets listed though Chrome names no frame or initiator for them, tabs kept apart, frames with `--frames on`, `--around` and `--from`), what a page shows, outlined by the page agent and checked node by node in Chrome, the Standard preset chosen in the popup and its outlines read back with `netcapture outline` (after a load, an action, a commit the page answers, a route change, a frame's first click, Snapshot now and Stop, one the same as the one before, credentials masked) and what an outline costs on the fixture site's largest pages, page activity kept in the browser for a server that does not keep it, and the web UI's Timeline, event panel and Requests on a capture of a page that writes HTML, scripts and terminal escapes, shown only as text under the page's Content-Security-Policy, the blog admin walked with Standard and read back with `netcapture screens`, `screen` and `coverage`, and a capture exported as a WACZ and read back record by record (a stylesheet revalidated with a 304, a gzip-compressed script and a text in windows-1252 that Chrome decodes, an image behind a redirect, the keys of a POST and a PUT, preflights, beacons and aborted requests left out, cookies and a password nowhere). Also release 1.0.0's extension against this checkout's servers, its capture's screens read by this checkout's CLI, and this checkout's extension against release 1.0.0's reference server |
| `npm run test:compat` | Release 1.0.0's conformance suite and CLI against the reference server and the application, each also with the blobs feature listed, its CLI then reading a capture whose bodies are blobs, and this checkout's suite, reports and WACZ export against release 1.0.0's reference server (`test/compat/`) |
| `node test/measure/blob-walk-cost.mjs` | What a walk and a sweep of a large project cost each server, request by request, on files it makes and removes, for the bound on `view=blobs` that [docs/self-hosting.md](self-hosting.md#blobs-on-vercel) gives. Not run by CI |

CI runs all of them but the last, and runs the conformance suite against the reference
server, the application with filesystem storage, and the Docker image. It also
runs the concurrent-write, oversized-chunk, dot-only-name, streaming,
read-failure, chunk view, policy, events, at-rest, blobs, blob-reads and blob-sweep tests from
`npm test` against the application with filesystem storage. The browser tests
run with Chrome for Testing, and their logs are kept when they fail. A job
that does not block a merge exports WACZ files and checks them with
external validators, py-wacz's `wacz validate` and `warcio check`, which it
installs for itself: they are never dependencies.
`test/e2e/README.md` describes the browser-test harness.
