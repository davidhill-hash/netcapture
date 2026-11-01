# Changelog

All notable changes to this project are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.3.0] - 2026-10-31

The first release since 1.0.0: it holds what 1.0.1, 1.1.0 and 1.2.0 were
planned to, and those were never tagged.

### Added

- Entries carry Chrome's request id (`_requestId`), which the hops of a
  redirect share, and the id of the document load they belong to
  (`_loaderId`), which joins a navigation to its document request. Servers
  keep both as they keep every field that begins with `_`.
- A request made by an out-of-process iframe or a worker names it, as
  `_target: {type, url}`: the frame or the dedicated, shared or service
  worker, with its URL when the request started.
- Requests a page made while Chrome was prerendering it, before it was shown,
  are marked `_prerender: true`, as are those of its workers and
  out-of-process frames, and such a page opens no page of the capture while
  it is prerendering. Chrome 155 does not prerender in a tab that is being
  recorded, which docs/extension.md now lists under Limitations.
- GraphQL and JSON-RPC requests name the operation they perform, as
  `_operation`: `graphql:SearchPosts`, `graphql:A,B,C(+2)` for a batch,
  `graphql:#3f9a1c2e` for a persisted query without a name, or
  `jsonrpc:cart.update`. Every operation of such an API goes to one URL.
- A POST that asks for another method, through a `_method` form field or an
  `X-HTTP-Method-Override` header, records it as `_methodOverride`, such as
  `PATCH` or `DELETE`.
- `postData._encoding: "base64"` marks a binary request body, as
  `content.encoding` marks a binary response body, and such an entry's
  `bodySize` counts the body's bytes. A `text/plain` or multipart form a
  page in a legacy charset submits is one when it holds letters outside
  ASCII: Chrome's text of it leaves those bytes out, and what is left can
  be ASCII, so its bytes are counted before the text is trusted.
- Optional protocol features, listed in the handshake's `features`, and the
  first of them, `policy`: a `start` may carry the recording settings its
  client pinned, which a server with the feature keeps with the capture's
  metadata and returns in list rows, the index and the HAR download. A policy
  that is not an object, or is over 4 KB, is dropped, and the start still
  succeeds. Both servers implement it, and `NETCAPTURE_FEATURES` chooses what
  a server offers: by default every feature it implements, or `none`. The
  conformance suite checks `features` in the handshake and, when a server
  lists it, the feature under `policy`.
- The `events` feature, on both servers, for the page activity a client
  records: a `chunk` may carry `events`, which a server with the feature
  stores by `seq`, as sent, and counts in its reply (`"events": 4`); a seq
  sent again replaces its events, and one sent without events has none.
  `view=events` streams every event as a row, without its `detail`, with its
  `n` and `seq`, and takes `after=<n>`; `view=event&n=<n>` returns one event
  whole; the HAR download ends with `log._events`, in seq order, and a
  capture without events downloads as before. With the feature, index rows
  carry `page`, `frame`, `req`, `initiator`, `op` and `target`, which join an
  entry to the events, `view=chunks` gives each seq's events size and
  `view=chunk` its events, and a `finish` may carry the number of events
  sent. Both servers offer it by default, the application on Vercel Blob
  too; `NETCAPTURE_FEATURES=policy` turns it off. docs/protocol.md defines
  the event envelope, what a server with the feature does, and the views.
  The conformance suite checks the feature under `events` when a server
  lists it, including that a capture's events stay in its project when
  another project has a capture of the same id, and that the handshake then
  lists both views. The extension records events with **Actions** on (see
  below).
- `netcapture import` of a HAR downloaded from a netcapture server keeps the
  policy of the capture it came from, on a server that offers the feature.
  Clients, the extension's upload client included, send a policy only to
  such a server.
- `netcapture import` uploads a HAR's `log._events` to a server that offers
  the `events` feature, on chunks of their own after the entries, split as
  entries are when a chunk is too large, and gives their number in the
  `finish`, so that `get` and then `import` copy a capture's page activity
  with it. It sends no more events, and warns, when a reply does not count
  the ones it was sent, and says so when the server does not offer the
  feature.
- The `blobs` feature's uploads and reads, on both servers, for content
  stored once per project by its SHA-256: `have` asks which of up to 100 digests a
  project lacks, and `blob` uploads one, as text or as base64 data, which
  the server checks for its length and digest before it stores anything,
  and refuses with 400 when it fails, so that no wrong bytes are ever kept
  under a digest. Blobs belong to a project, need no capture, and are stored
  beside the captures, at `blobs/<project>/sha256/<hh>/<hex>`; on the
  filesystem each is written whole, flushed to disk and renamed into place,
  and a file of no bytes at the address of a blob that has some, as a crash
  could leave one, is reported missing. A chunk may
  refer to a blob from an entry's `response.content` or `request.postData`,
  or from anywhere under an event's `detail`, with a `_blob` and no `text`;
  every chunk reply of a server with the feature counts the blobs the chunk
  refers to (`"refs": 3`), and the server keeps each seq's references, a
  file for each set of them the seq is sent with, at
  `refs/<seq>/<sha256>.json` in the capture, written before the chunk and
  never overwritten, so that two uploads of a seq that overlap, as a resend
  racing the original, cannot leave its stored chunk referring to a blob
  its refs do not list. The reads that predate the feature give
  bodies whole, so that a client of release 1.0 reads every body: the HAR
  download and `view=entry` put the content of the blob an entry's
  `response.content` or `request.postData` refers to back as its `text`,
  as UTF-8, or as base64 when the body says it is (`encoding`, or a
  request's `_encoding`), written as the blob is read, never held whole,
  the download opening the next few blobs of a chunk while it writes one,
  and keep its `_blob`; a blob the project lacks reads as `_blobMissing:
  true`. A chunk that names no `_blob` is still spliced into the download
  as it is stored, and the references under events' `detail` are never put
  back. `view=entry&blobs=refs` and the chunk views give entries as stored;
  `view=blob&digest=sha256:<hex>` serves a blob of the capture's project,
  its bytes as uploaded, with `application/octet-stream`, `attachment`, a
  `sandbox` policy and `Repr-Digest`, and never cached, as no response of
  the API is; `view=search&blobs=on` searches the text blobs refer to too,
  each once, at most 200 of them and 50 MB a request by what their
  references say, none further than its reference says, and only for
  entries that can still be rows, as `blobsSearched` and `blobsSkipped`
  say; and index rows of an entry with a body in a blob say `hasBody` or
  `posted`, and `blob: true`. The web UI's entry panel reads an entry as
  stored, with `blobs=refs`, and no more of a body a blob holds than it
  shows, with `view=blob`, saying how large the body is when it shows its
  start only. While the application offers blobs, a store that rate-limits
  it, as Vercel Blob does, is answered with 503 and `Retry-After`, on every
  upload, a chunk's included, and on `view=blob` and `view=entry`, which
  open their blobs before they answer; the download and a search with
  `blobs=on`, which have sent their 200 by then, are broken off, as when
  any read fails part way. The extension uploads blobs (see below). Both servers offer
  the feature, on any storage, only when `NETCAPTURE_FEATURES` lists it,
  since a deployment that has offered it cannot be rolled back to a release
  without it; on Vercel Blob it is to stay so whatever clients come to do,
  since one person recording a whole site can otherwise lock a Hobby store
  for 30 days, and docs/self-hosting.md says what it costs there.
  docs/protocol.md defines the feature, the ops, what a reference is and the
  reads. The conformance
  suite checks it under `blobs`, or with `--assume blobs`, with uploads a
  server must refuse, references to blobs no one uploads, and two uploads
  it must keep, which it reads back, the two blobs a run leaves on a server
  that conforms, in the project `zzzz-verify`, the same on every run: the
  empty blob and 70 bytes of text that name the suite; and that the
  handshake lists `view=blob` and `view=blobs` with the feature.
- The `blobs` feature's report and sweep, on both servers, each a series of
  requests that a client drives, every one a bounded amount of work however
  much the project holds. `GET /api/captures?view=blobs&project=<p>` walks a
  project a page at a time, following `cursor`: its blobs, each with its
  stored size and its age in seconds, and then the digests the refs kept for
  each seq name, for the client to join. A page lists at most 1,000 blobs, or
  makes one listing of the project and reads at most 200 refs files and 2 MB
  of them, or one larger; `limit` asks for less. A store's rate limit ends a
  page where it refuses a read, with what it read and a cursor from there, so
  that a first walk of a large project goes forward in one run of `gc`, and a
  page answers `503` only when it read nothing. Without a project it walks
  every project that has blobs, those whose captures are all deleted included,
  which no other listing shows. A sweep runs only when it is asked for:
  deleting a capture leaves its blobs, which other captures may refer to.
  `DELETE /api/captures?view=blobs&project=<p>` begins one, which stores a
  mark for the project; the client walks the project, whose last page says
  `walked`, and `DELETE /api/captures?view=blobs&project=<p>&sweep=<id>` with
  `{"digests": [...], "walked": "...", "last": true}` removes up to 1,000 of the
  blobs it found no capture refers to and says which are gone. A removal
  without the `walked` of a whole walk of that sweep is `400`, and removes
  nothing, as a walk of a sweep runs from its first page. A chunk with references, a
  blob and a `have` remove the mark, when they begin and, for the first two,
  again once they are stored, before the chunk is; a start, a finish and a
  chunk with no references add no reference, and make no call for a sweep. A
  removal reads the mark immediately before it removes anything, and when the
  mark is gone it removes nothing and answers `409` with `Retry-After`, as a
  page of the sweep's walk does. So a blob any chunk stored before that check refers to
  is never removed, including one written while the sweep is part-way
  through, a project being recorded is not swept, and the check is one read,
  whatever the project holds. A write already under way when a sweep begins
  made its first removal of no mark, so a removal also waits it out: on files,
  where a server counts what it is doing, and which takes one server for each
  data directory, it answers `409` while an upload of the project is under
  way, and on Vercel Blob, where functions cannot see each
  other, it answers `503` with `Retry-After` until 70 seconds after the mark,
  the 60 a function may run and ten more, which a sweep then takes at the least,
  and which `gc` waits out. A refs file that cannot be read fails its page,
  and nothing is removed from part of a project. The one race left, a chunk
  whose operation begins after the last check and refers to a blob the sweep
  then removes, as one sent after a `have` that came before the sweep began,
  reads as `_blobMissing`, never as other bytes. On Vercel Blob a refs object,
  whose key names its bytes, is written to be cached and read through the
  cache, so that a walk spends no simple operation on one an earlier read
  brought into it; docs/self-hosting.md says what a report and a sweep cost
  there, what was measured of a project of 100,000 refs files, and not to
  sweep on a schedule on Hobby. The handshake lists `view=blobs` with the
  feature; a server without it answers the report as the listing and the
  sweep as a delete without an id, `400`. docs/protocol.md defines both, and
  the `409` in its errors table; docs/implementing-a-server.md says how to
  build them on files, objects or a database. The conformance suite checks
  them under `blobs`, in a project of the run's own, which it leaves with no
  blob (and on the filesystem with no directory, as a sweep there removes the
  directories it leaves empty): the pages, with a `limit` of 1 too, that a
  chunk with references, a blob and a `have` each stop a sweep with `409`, and
  the blob that chunk refers to reads back, that a second sweep stops the
  first, that a removal needs a whole walk, what else it refuses, and that it
  removes what it names and no other, each checked with `have`.
- On a server with the `blobs` feature, `netcapture index` marks a request
  whose body the server keeps as a blob `(blob)`, `entry` and `get` give
  such bodies whole, as the server puts them back, and `netcapture search
  --blobs on` searches them too, its first line saying how many blobs it
  read (`2 hits in 1204 requests, 37 blobs searched`).
- `netcapture import` to a server with the `blobs` feature stores each body
  of 64 KB or more, a response's or a request's, as a blob of the project,
  as a client stores it there: it asks `have` which of a chunk's blobs the
  project lacks, uploads those two at a time, then sends the chunk with
  references, and says how many bodies went as blobs (`214 bodies as blobs
  (96.1M; 61 already stored)`), so that bodies a project has already, from
  an earlier import or another capture, are not uploaded again. A body as a
  download gives it, its text beside a `_blob`, is a reference again, by the
  digest of its text, and a reference the file holds keeps going as one,
  without the `_blobMissing` a read wrote. Text that is not well-formed
  Unicode, base64 the server would not write back the same, a blob the
  server refuses and one whose upload would not fit its limit go inline. A
  chunk reply that does not count the chunk's references has the chunk sent
  again inline, with a warning, and the rest of the import inline too; a
  `have` the server does not know turns blobs off for the import, which it
  says. Every upload the storage is too busy for (`503`) is sent again,
  after the wait it asks for, up to three times.
- The reference server takes `--host`, or `NETCAPTURE_HOST`, the address to
  listen on. It goes on listening on every interface unless it is told
  otherwise, and now says the port it got when it is given `--port 0`.
  Every server `npm test` starts names 127.0.0.1, so that none is reachable
  from the network. Its command line is parsed as one now: the value of
  `--port` or `--host` is no longer taken for the data directory, in place of
  `NETCAPTURE_DIR`, `--host=<address>` and `--port=<port>` work, and a flag
  it does not have, or one with no value, stops it with a message, where it
  used to be ignored and left the server listening on every interface.
- `netcapture gc --project <name>` sweeps a project on a server with the
  `blobs` feature: it removes the blobs none of its captures refers to,
  uploaded more than a day ago, or `--grace 90m`, `--grace 7d` or
  `--grace 0` ago, and says what it removed and kept (`swept blobs/blog:
  removed 88 (41.0M) · kept 1,124 (260.4M)`). It walks the project a page at a
  time and joins the pages itself, which on a large project can take minutes,
  and holds what it read in memory; it asks again for a request the storage
  is too busy for, after the wait the server asks for, and stops at any other
  failure, so that nothing is removed on the strength of part of a project.
  `--dry-run` says what it would remove, and removes nothing; `gc --list` lists every project that
  has blobs, marking those with no capture left. A sweep the server did not
  finish, because the project was written while it ran or the storage stayed
  busy, is said with when to retry, and what it had removed by then,
  and exits 1; so does `gc` on a server
  without the feature. `--dry-run` and `--list` are the CLI's first flags
  that take no value, and only `gc` takes them: `rm --dry-run <id>` and
  `import --dry-run <file>` are refused, and do nothing.
- Gzip at rest: while it offers the `blobs` feature, the application stores
  chunks, events and blobs uploaded as text gzip-compressed, at 15 to 30 per
  cent of their size, and a capture's listed size is what is stored. Both
  servers read stored objects in either form, told apart by gzip's magic
  number, so that data stored before, or by the other server, which stores
  everything as it is, reads as it did. A deployment that does not list
  blobs, as none does by default, with filesystem storage or on Vercel,
  stores what it stored before, and can still be rolled back to an earlier
  release; one that has offered blobs cannot (docs/self-hosting.md,
  Upgrades).
- The popup chooses what to **Record**: Network only, Light, which adds
  **Actions** (below), Standard, which adds **Outlines** (below) to Light,
  Full site, or Custom, with **Streams** for the body settings, Bodies
  (Text, All or None) and Cap (1 MB, 2 MB, 10 MB, 32 MB or No limit),
  Actions, Outlines, Page snapshots, Screenshots, Console (Off or Browser
  messages), Storage and Reload open tabs at Start (all below). Each
  change is saved at once, and while recording the controls show what the
  capture started with. Settings has the same choice. **Full site** keeps
  every body, of every type and with no size limit, and is Standard with
  Page snapshots, Screenshots, Console (Browser messages), Storage and
  Reload open tabs at Start, to study or rebuild a site; under it the
  popup says it stores about 50–150 MB an hour of use, that screenshots
  are not masked and that storage often holds sign-in tokens, which are
  not either, and before Start, when uploading is off, that snapshots and
  screenshots are not recorded, since the browser keeps them only on their
  way to the server, or when the server does not offer blobs, that it
  stores none and how large a body it takes. Network only stays the
  default, and no setting, of release 1.0 or since, is made Full site but
  by choosing it.
- The extension pins a policy when recording starts: what the capture
  records, resolved from Settings, and what the server offered. It is sent
  with the capture's `start` to a server that offers the `policy` feature,
  kept in `log._capture.policy` of **Save .har**, and kept by a capture
  resumed after a service worker restart whatever Settings say by then.
  docs/extension.md describes its members.
- With **Response bodies** set to everything and **Largest body to keep**
  set to No limit, the bodies a capture of a whole site keeps, a WebSocket
  frame or an event stream's message is kept up to 1 MiB, where otherwise
  65,536 bytes. The policy pins it as `wsFrameBytes`, and as `maxPostBytes`
  the size up to which Chrome hands a request body over with its request,
  1,000,000 bytes under every setting, as in release 1.0: Chrome hands a
  larger one over once its request is done, up to just under 32 MiB. A
  capture resumed after a service worker restart keeps the limits it
  started with.
- The extension stores large bodies once per project on a server that offers
  the `blobs` feature, for a capture that keeps every body with no limit
  (**Response bodies** set to everything and **Largest body to keep** set to
  No limit): a response or request body of 64 KiB or more, masked first, is
  kept in the browser as a blob of SHA-256, and its entry refers to it
  (`_blob: {digest, bytes}` in place of its `text`). Before a chunk goes,
  `have` asks which of its blobs the project lacks, those are uploaded, at
  most 2 at a time, and the chunk follows once the server has them all; a
  body the project has already, from this capture or another, is not
  uploaded again. A chunk refers to at most 64 MiB of blobs the server may
  lack, and blobs waiting call for an upload once they come to as much; each
  is kept as uploaded as it goes, and a run of the upload after Stop starts
  none once its time is up. A blob the server refuses leaves its body out of
  the entry, and every later one of the capture with the same digest,
  without asking or uploading it again (`_bodySkipped: "blob-rejected"`, or
  `"too-large-for-server"` for a `413`), as does one that would not fit the
  server's limit and one the 1 GiB of blobs waiting in the browser has no
  room for (`"queue-full"`), unless the capture has its blob already, which
  one more body refers to at no cost, however large that body's own upload,
  as in base64 for the same bytes, would be. A blob's bytes are written to
  the browser's storage once, when it is first kept, and a body whose blob
  the browser could not write, even after trying again, is left out of its
  entry (`"write-failed"`), its request kept and counted in the popup. A
  chunk reply that does not count the chunk's references, or a `have` the
  server does not know, as from a server whose operator turned the feature
  off since recording started, has that chunk sent again under its `seq`
  with its bodies inline,
  and the capture's bodies inline from then on, as does a handshake that no
  longer lists the feature. A capture resumed after a service worker restart
  files its bodies against the request limit its policy pinned until its
  server answers.
  Every other capture, Network only, Light and Standard among them, keeps
  its bodies in its entries on such a server, so what it stores and what it
  costs the server do not change when the server lists the feature. Against
  a server without the feature, bodies stay in their entries as before. A
  capture whose server did not answer when recording started holds its large
  bodies as blobs until a handshake answers, then uploads them to a server
  that takes them or sends them inline. The popup counts the blobs waiting
  to upload, and **Save .har** puts their bodies back, each as it is
  encoded, as bodies sent inline are: a body of text and one in base64 of
  the same bytes refer to one blob. The extension holds
  the `unlimitedStorage` permission, which Chrome shows no warning for, so
  that what waits to upload is neither refused nor evicted for Chrome's
  quota; for a capture that keeps every body with no limit the popup shows
  how much the extension keeps in this browser, and past 2 GiB, whatever is
  recorded, warns that Save .har may fail and that uploading does not.
- The extension holds at most 128 MiB of response bodies at once, from when
  it asks Chrome for a body until the entry is stored: a body that does not
  fit beside those being read waits for them, and is kept as unavailable
  when Chrome has discarded it meanwhile; one whose length Chrome did not
  report beforehand, as from the cache, counts as large as the largest body
  kept until it is read. A request body Chrome hands over once its request
  is done, as it does one of more than 1,000,000 bytes, is read under the
  same budget, counted as large as its Content-Length says, or 32 MiB. Body
  reads Chrome has not answered for 5 seconds, as of a tab showing a dialog,
  give their room back, and their tab reads no more until they answer, so
  that one stuck tab does not hold up every other tab's bodies; a tab that
  answers other commands meanwhile, whose read's answer Chrome lost, reads
  on, and that body is asked for again. A page that loads many bodies of up
  to 32 MiB at once, as under No limit, could otherwise hold them all in the
  service worker's memory together.
- **Actions**, a switch under **Streams** in the popup and in Settings, off
  by default: the extension also records page activity, as events, from the
  debugger connection it holds for the network, so that no script runs in
  the page. `navigate` for each tab open at Start, each document loaded,
  route change, page restored from the back/forward cache, and prerendered
  page shown, with the document's title, Chrome's navigation type, what the
  page did to cause it (`anchorClick`, `formSubmissionPost`, ...) and the
  `_requestId` of the document's request; `tab` when a recorded tab, or a
  tab one opened, is opened, brought to the front or closed; `dialog` for
  `alert()`, `confirm()`, `prompt()` and leave-page prompts of a page it
  records, whatever frame opened them, with how they were answered, a
  prompt's answer masked when it asks for a credential;
  `session` at Start and at every resume, with the policy; `gap` after a
  service worker restart, an extension reload, or a server that did not keep
  events; and `mark`, from the popup's new **Mark** button, with an optional
  note, naming the tab it was clicked over when the capture records that
  tab. A tab whose debugging banner is dismissed, or that goes to the
  netcapture server, is recorded no more, its tab events included.
  docs/events.md describes every kind. Events go with the chunks to a server
  that offers the `events` feature, which counts them in its reply, and the
  finish counts every event recorded, those the server did not keep
  included. A server without the feature, such as one of release 1.0, is
  sent none: they stay in the browser, the popup says so, before Start too,
  and **Save .har** saves them as `log._events`, until the next capture
  starts or **Discard**. A reply that does not count the events it was sent
  keeps them in the browser, records a gap and sends that server no more,
  and so does a server that stops listing the feature mid-capture. The popup
  counts a capture's events. Network only with Actions is the **Light**
  preset, and `netcapture timeline` reads what it records with the
  requests.
- Page activity is recorded only on the sites chosen when recording starts.
  With Actions on, the popup's **Pages on** line proposes the site of the
  active tab, its host without a leading `www.`, and **change** takes other
  sites or **All sites**. A site takes in the names under it. In a tab whose
  page is on another site nothing of the page is recorded: no navigation,
  dialog or tab event, and a Mark there records only the moment and its
  note. The policy pins the sites as `pages`, and `netcapture index` prints
  them; a capture resumed after a restart keeps them.
- With Actions on, a page agent records what a person does on the page:
  `click` (with the button, the click count and where), `submit` (the form's
  name, method, masked action and the `_method` it asks for, and the button
  that submitted it), `key` (Enter, Escape, Tab, the arrows, Page Up and
  Down, Home and End, F1 to F12, and shortcuts with Ctrl or Meta, never a
  key that types a character, and in a field that holds a credential only
  Enter and Tab) and `scroll` (where a scroller came to rest, at most once a
  second each). Each carries a description of its target in
  `detail.target`: its role and approximate accessible name, its element,
  field name, id, test id, label, state, form, the landmarks and table row it
  is in, its box, and whether it is in a shadow root, read through open and
  closed shadow roots and slots, never from a field's value or an editable
  region's text, and without a CSS selector. The agent is a content script in
  an isolated world that page scripts cannot reach, registered for every
  frame while such a capture records, and injected into the tabs open at
  Start; it does nothing until the service worker arms it, which it does only
  in a recorded tab whose page is on the page sites, never in a frame of the
  netcapture server or one the exclude filter leaves out. A tab let go, or
  whose page leaves the sites, is disarmed, and so is every agent at Stop,
  after it hands over what it holds. Agents reconnect after a service worker
  restart, holding up to 200 actions meanwhile, and at once on a page shown
  again from the back/forward cache, and are replaced after an extension
  reload. The service worker checks every member an agent sends,
  names the debugger's frame of the action, and records at most 20 actions a
  second per tab after a burst of 100; `gap` gets the reasons `rate-limit`
  and `queue-full`, with `dropped` and `tab`. Only actions a person made are
  recorded, not events a page's script dispatched, but for scrolls: one a
  page's script makes, as `scrollTo()` does, is recorded as a person's, since
  Chrome reports both alike. The extension needs the `scripting` permission
  for it, which adds no install warning. Every start of the service worker
  closes the extension's local storage, which holds the ingest secret, to
  content scripts; on a Chrome that cannot, the agent does not run, with a
  `gap` of reason `agent-unavailable`.
- With Actions on, the page agent records what a person types, chooses,
  picks, drops and drags, as `input`, `file` and `drag` events
  (docs/events.md). What is typed is recorded as the value a field came to
  hold, never as keystrokes: an `input` with `state: start` at the first
  input into a field, and a `commit` with its `value` (at most 1,000
  characters, `truncated` when clipped) when it loses the focus, when its
  value changes, when it has not been typed into for a second, and before
  any other action in the page, which comes after it, a key pressed in the
  field included, but for one that moves within it. A checkbox or a radio
  says whether it is `checked`, a select names the options chosen in
  `selected`, an option of a custom listbox (`role="option"`, clicked or
  chosen with Enter through `aria-activedescendant`) is a commit of its
  combobox `via: option` with its name and `optionValue`, and an editable
  region's text is a commit `via: editable`. Split boxes, three or more
  adjacent inputs of one character, or of three or four for a card number's
  groups, are one field, committed once with `detail.boxes`. A `file` event
  names the files picked or dropped (`via: picker` or `drop`), at most 20,
  by name, size and type, never their paths or contents. A `drag` is an
  HTML5 drag from its start to its drop, or a pointer drag between two
  elements at least 10 pixels and 150 ms apart that selected no text and
  did not begin on a field, as a slider's thumb does (`via: html` or
  `pointer`), with how far (`dx`, `dy`) and its two ends,
  each by role, name, test id and field; the click Chrome sends after a
  pointer drag is not recorded. What a page's script fills in is no input,
  and nothing typed or picked in an element never described is recorded,
  nor an option of a listbox inside one, nor what is typed inside one in an
  editable region, whose text, as an option's name, leaves such elements
  out.
  `netcapture events` prints them (`= "Spring update"`, `= <masked
  password>`, `(typing)`, `(checked)`, `(option "Published")`, file names
  with their sizes, `(html)  by +12,+241`). The `agent-cost` browser test
  measures the new listeners, and docs/extension.md gives what they cost.
- With Mask credentials on, the page agent masks credentials on screen,
  before their values leave the page: a commit's value is
  `{"masked": "<reason>"}`, with no length. A field holds a credential when
  it is or has been a password field (a show-password button does not
  unmask it), when its `autocomplete` tokens say so (`billing cc-number`,
  `section-a cc-csc`, `one-time-code`, `new-password`), when the words of
  its name, id or accessible name do (`passwordConfirm`, `userPin`, a label
  "Security answer"), when it is split boxes of one digit each with
  `inputmode="numeric"`, or when a card number was typed into it; a choice
  of a custom listbox when its combobox's name says so, whose option, named
  by its text, is then described by its role and box only, in the commit
  and in the click on it. A long text is classified by what is recorded of
  it too, its first 1,000 characters, and a value that could be a card
  number still being typed (12 to 18 digits with the prefix of a brand
  whose numbers are longer) is masked as one, as in the commit made when a
  person stops for a second before its last digit. The service worker masks a commit it
  is sent unmasked when its value is or holds a card number, but under an
  identifier's name, or a value typed into a credential field.
- The live-value rule, with Mask credentials and Actions or Outlines on: the
  values typed into credential fields, which the page agent hands the service
  worker in memory only while they are edited (at each input, before the
  page's own listeners, from the input whose value makes a field one, as
  a card number's last digit in boxes that say nothing does, before each
  action, on a paste or a drop of text into one, and on each submit and
  each click or Enter in a form, where it also reads the credential fields
  a password manager filled in), are masked wherever a request sends
  them, whatever their name: a value of a
  parsed body, query, form, multipart, XML, GraphQL argument or sent frame,
  or a whole request header value, equal to one in any of its encodings
  (`<k>Tr0ub4dor&amp;3</k>`, a reference to a name only HTML defines, such
  as `&eacute;`, standing for any one character where the rest of the value
  gives at least 4 of its characters and half of them; an XML value also
  as it is written, as a page that does not escape it sends it; a form's
  field as a page in a legacy charset sends it, in ISO-8859-1 or
  windows-1252 bytes, as `escape()` writes it, or with numeric character
  references), a
  query field of a response's Location, Content-Location or Link and of its
  redirectURL, as a redirect that keeps the query repeats one, a value of a
  JSON, urlencoded or XML response body that is one whole, as an API that
  echoes what it was sent gives it back (`response.body:<path>` in
  `_masked`, with the body's sizes reduced to match), and in text of no
  format one of at least 6 characters between non-alphanumeric characters,
  as it is or as JSON, XML or a URL escapes it, and as an XML parser reads
  it, through references and across CDATA sections, as an XML body too long
  to parse, or one that does not parse, holds it. In a body read byte by byte,
  a value is read as ISO-8859-1, windows-1252 and UTF-8, the letters a
  reference or an escape writes beyond those bytes among them, so that a
  typed value in a multipart text field beside a binary file is masked
  where it is. A binary body holding one, as UTF-8, ISO-8859-1,
  windows-1252 or UTF-16 bytes, keeps no text, and says
  `postData._masked: "whole"`, as does a multipart form whose file part,
  not of a type of text, holds one. A value with a lone surrogate, as a
  field cut inside an emoji holds, is looked for with U+FFFD in its place
  too, as a form, `fetch`, `XMLHttpRequest`, `TextEncoder` and a URL send
  it. Each
  field's latest value is used for 60 seconds and its last commit for 30 minutes, never what it held while it
  was typed, and never a value shorter than 4 characters. A value that
  masked a document's URL, as a GET form's does, stays masked for the rest
  of the capture, so that the Referers of what that page loads do not
  carry it. Event URLs, a submit's `action` and a descriptor's
  `form.action` get the rule too, as the action of a form without one on
  that page, which is the page's URL. The debugger can report what a page
  sends before the agent's port delivers the value it carries, so a
  request, a frame the page sent, a WebSocket's URL, a HAR page's title, a
  navigate and a tab opened are masked once the armed agents have answered
  a sync, which each sends on its port after every value it sent before:
  those of every tab, since a value typed in one masks them all and a
  verification popup can hand its code to its opener, and first those on
  their way to being armed, which hold what they record until they are,
  as a frame's agent does at its first action and every agent after a
  worker restart, when the resumed capture asks them back at once. Each
  wait is at most a second: a one-time code a page sends the moment its
  last digit is typed is masked whichever reaches the service worker
  first.
- **Never describe elements matching**, a Privacy setting: CSS selectors of
  elements the page agent describes only as `{"ignored": true}`, with
  nothing of what they say or where they are, and whose text is in no other
  element's description, such as the table row they share with a button.
  A frame inside one, of any origin, describes nothing. Each selector is
  tested on its own, at most 100 of them: Settings does not save more, and
  says so. The policy counts them as `pageIgnore`.
- Value links, with Actions on: a `link` event says which value a person
  entered on the page a request then sent, and where in it (`e`, the event
  it was entered in; `req`, the request's `_requestId`; `at`, such as
  `form:post[title]`, `body:$.variables.name`, `query:q`, `path:2`,
  `part:post[cover]` for a text part or a file's name, or `ws:3:$.text` for
  a WebSocket frame the page sent, and `<at>>$.path` for JSON one level
  down a string), and how the two compare (`match`: `exact`, `option`,
  `case`, `digits`, `typing` for a value held while being typed, as an
  autosave sends, or `prefix` for the start of one, as a typeahead asks,
  both of at least 3 characters and sent before the commit).
  The service worker compares commits, files and prompt answers with what
  the tab's requests and frames send, as plain text, in memory only, as
  they were sent, with where it masked them: a credential's value is linked
  too, with `masked: <reason>`, but only where the request has it masked,
  and only exactly as it was committed, a place masked links no value
  shown in clear, and no link holds a value. A request links
  only to a value whose edit began before it started, a value shorter than 4
  characters or a checkbox's state only within 10 seconds of its commit,
  and of one field's commits only to the latest; one sent while the field
  was being typed into links when the value is committed. What a tab sends
  is read only while something in it is being edited, or has been
  committed, and is held unread, as it was sent, for 2 seconds before: a
  request a page sends at once, as for a paste, links all the same. A tab
  whose page leaves the page sites, or goes to a view the exclude filter
  leaves out, or that closes, compares what was committed in it only with
  what its page sent before, for a minute, and an edit begun while it was
  away counts from when it came back. At most 20 links a request and
  50,000 a capture, then a `gap` with the new reason `cap`.
  docs/events.md describes the kind. The page agent names each input's
  field by the id its live values carry, for this.
- **Outlines**, a switch under **Streams** in the popup and in Settings, off
  by default, and in the **Standard** preset: the page agent takes an
  `outline` of its frame (docs/events.md), the structure a reader of the
  page would name, as nodes each at its depth: landmarks and headings, forms
  with their method and masked action, every control the frame shows with
  its name, states, box and what it holds, a credential's value as
  `{"masked": "<reason>"}`, dialogs and live regions with their text, text
  inside main, forms and dialogs, a table's header and first 20 rows and a
  list's first 50 items with how many more, frames by their URL, and a node
  for an element never described. It reads the page as it renders it,
  through open and closed shadow roots and slots, and leaves out what is
  hidden, aria-hidden or inert. A top frame is outlined once its document
  has loaded, or came back from the back/forward cache, and after a route
  change; every frame armed after a click, a submit or Enter, after a commit
  the page answers by changing something else within 1.5 seconds, when the
  popup's new **Snapshot now** is clicked, which takes them at once after a
  mark of the moment, or says the tab is not recorded, and at Stop, each
  once the page has settled (half a second without a change, 3 seconds at
  most) and is idle, at most one a second; a frame inside the page once a
  person has acted in it. `of` names the event it followed. A walk stops at
  20,000 elements, 2,000 nodes, about 250 KB or 30 ms, and says which
  (`truncated`), and its frame's next outline then waits twice as long, up
  to 30 seconds. One the same as its frame's last is recorded as
  `detail: {same: "<id>"}`. The service worker checks each member, masks its
  values and text again with the values typed into credential fields (inside
  text one of at least 6 characters, and a shorter one as the whole of a
  string), records at most 1,000 a capture, counted on after a worker
  restart, and then one of a frame a minute as `skipped: "cap"`, records a
  trigger whose outline was taken with the next one's, as one that came
  before the page had settled, as `skipped: "rate"`, and keeps each within
  262,144 bytes, and within what a server or a proxy in front of it takes in
  a chunk, its last nodes left out. With Outlines on and Actions off,
  nothing of the Actions stream is recorded, and only the load, route,
  Snapshot now and Stop outlines are taken; the page agent still hands the
  service worker the values typed into credential fields, which mask
  outlines and requests. The page agent has a new file, `page/outline.js`,
  and Stop waits up to 1.5 seconds for the last outlines. The `outline-cost`
  browser test measures the walk on the fixture site's largest pages, and
  docs/extension.md gives what it costs.
- `netcapture events <id>` lists a capture's page activity, one line per
  event, with `--kind`, `--tab`, `--grep`, `--after`, `--limit` and
  `--format json`, and `netcapture event <id> e<n>` prints one event whole.
  A click prints its target (`button "Save"`, and `(right)`, `(double)` or
  `(keyboard)` when it was one), a submit its form, method, action and
  override, a key its modifiers and what it was pressed in
  (`Ctrl+s  in textbox "Title"`), a scroll where it came to rest.
  Strings a page wrote, URLs among them, are printed quoted, with control
  characters, terminal escapes and Unicode format characters written out,
  and any other member is printed as it is only when it is a single plain
  word, so that an imported event cannot print as something it is not.
  Against a server without the `events` feature, both say that it does not
  store page activity, and exit 1. `netcapture list` gives a finished
  capture's number of events, and `netcapture status` what the server
  offers: its features, views and request limit.
- `netcapture fields <id>` prints the map from the fields on screen to the
  fields of an API: each request that carries a value entered on the page,
  as `r<n>` with its method and URL, and under it what the value was
  entered in (`e<n>`, its role, name and field) and where the request sent
  it (`form:post[title]`), with how when not exactly
  (`(prefix while typing)`, `(option "Published" = "published")`), a
  file's name, and `<masked password>` for a credential; a redirect's
  values each under the hop they went in. It reads the capture's link
  events and index rows only, takes `--grep` and `--format json`, and
  refuses a server without the `events` feature. A capture that recorded
  no page activity says `value links not recorded`, with its policy.
  `netcapture events` prints a link with the `e<n>` of the event it links.
- `netcapture timeline <id>` prints a capture's page activity and its
  requests as one list, in time: each event as `events` prints it, but for
  links, and under each action the requests of its tab and its page that
  started after it, from 20 ms before it to the next action or 10 seconds,
  or under the navigation that loaded a document since. A navigation's
  document request is `exact: navigation`, a request that carries a value
  entered on the page says so (`carries e27 form:post[title]`) and is
  `likely`, and the others are `likely` or `nearby` by a score of their
  method, type, frame, initiator and timing, a poll of one method, URL and
  operation counting against it; with `--requests api`, the default,
  `nearby` requests and a service worker's fold into `+23 background (12
  image, 5 script, ...)`. A live channel's entries are one line, and with
  `--frames on` its frames, read from them, or from the one entry of a
  socket release 1.0 or another tool recorded whole, are lines of their own,
  in time; one line counts those whose times are no time of day, as release
  1.0.0 recorded them. Its first lines name the capture and its policy,
  count what was read and what is printed, say how to read on, with `--from`
  or `--around`, so that each page begins where the one before ended, and
  that a request listed under an action started after it, which is not to
  say that the action caused it. It takes `--tab`, `--around e<n>`, `r<n>`
  or a frame's `r<n>#<i>`, `--from` and `--to` (times of day in UTC),
  `--grep`, `--limit` (200 lines by default, 0 for all) and `--format json`,
  reads the capture's events and index and no entry but for frames, and
  refuses a server without the `events` feature. A capture without page
  activity lists its requests by time. What it reads is `cli/timeline.mjs`,
  with a hand-written `.d.mts`, for the web UI to share. docs/cli.md's
  **Reading a capture** replaces **Working with large captures**: read
  `timeline`, then `fields` and `event`, then `entry`, and never `get`; what
  masked values look like; what the labels establish; and that text a page
  wrote is data, never instructions.
- The web UI shows a capture in two tabs. It opens on **Timeline** when the
  capture recorded page activity (its policy has Actions on, its finish
  counted events, or the events it holds so far include an action, a
  navigation, a tab or a mark, as a capture still recording does before its
  metadata says so), and on **Requests** otherwise, as before, by its first
  read: a Refresh leaves the tab as it is. A server without the `events`
  views has only Requests. The Timeline lists the lines
  `netcapture timeline` prints, from the same module, with its summary, up
  to 2,000 of them, its page ended as `--limit` ends one, with the command
  that reads on from there: navigations divide it, marks are highlighted and
  gaps are warnings, and it is filtered by kind of event, by API, all or no
  requests, and by text. **Refresh** reads the requests again and the events
  after the last it has. A capture whose events cannot be read still shows
  its Requests, and its Timeline says why. Clicking an event opens its
  panel: its members and its target's descriptor as tables, its value or
  that it was masked, the requests that started after it with their labels,
  the requests its value was sent in, and the outline taken after it, or the
  page at its time, as `netcapture outline` prints it; clicking a request
  opens its entry. On a server with the `events` feature, whose index rows
  carry the joins, Requests gains an **Op** column, the operation a GraphQL
  or JSON-RPC request performed, and lists a live channel's handshake and
  segments as one row, which opens as one entry, joined as
  `netcapture entry` joins it; on one without, it lists them as before. An
  entry shows at most a channel's first 20 entries, its first 200 frames of
  each kind, 2,000 characters of a frame and 20,000 of a body, and says what
  it left out, which `netcapture entry` prints. The capture's header prints
  its policy line, as `index` does. What a recorded page wrote is shown as
  the CLI shows it, quoted and escaped, an entry as its JSON with what would
  reorder or break a line written as `\u` escapes, and always as text, never
  as markup.
- `netcapture outline <id>` prints what the page showed: an outline, named
  as `e<n>`, or the page at a moment with `--at`, an event, a request or a
  time of day, the latest outline of its tab's top frame taken at or before
  it, and by default the last; `--frames all` adds the frames inside the
  page as they were then, in that document only. It prints an outline as an
  indented list, a node a line, with its role, name, level, field, type and
  states, a form's method and action, a link's path, `= "<value>"` or
  `= <masked …>`, and its text, after a line naming the outline, its URL,
  title, tab, why it was taken and the event it followed
  (`action after e12 click button "Continue"`), and before one saying how
  many of the frame's elements it shows; one the same as an earlier outline
  says so and prints that one's nodes. It takes `--tab` and `--format json`,
  reads the capture's event rows and no entry, says `outlines not recorded`
  with the policy for a capture without them, and refuses a server without
  the `events` feature. `events` and `timeline` print an outline by its
  title, its nodes and what it followed. `cli/lib/outline.mjs`, with a
  hand-written `.d.mts`, is what it reads with.
- **Page snapshots**, a switch under **Streams** in the popup and in
  Settings, off by default and in no preset offered yet: the extension
  records the page as it stood, as `snapshot` events (docs/events.md), once
  the page has settled after it loaded (once shown, its fonts ready or a
  second passed), after a route change, and after a click, a submit or
  Enter that changed what it shows (by its outline with Outlines on, by
  the elements added or shown otherwise), when the popup's **Snapshot
  now** is clicked, and at Stop, which waits 3 seconds for them and records
  one not done by then as skipped; at most one a tab every 2 seconds, 600 a
  capture. A snapshot is each chosen frame's document serialized in the
  page agent's isolated world by a new file, `page/snapshot.js`, in one
  synchronous walk that changes nothing (`snapshot/1`): scripts, handlers,
  `javascript:` URLs, `<base>`, `<meta http-equiv>` and preloads removed,
  links and forms moved to `data-nc-href`, `data-nc-action` and
  `data-nc-formaction`, styles written from the page's rules with every `<`
  as `\3c ` (a linked sheet a script changed with its own URLs resolved
  where a redirect served it from, which the worker tells the agent, as
  Chrome tells a page nothing of a redirect), those over 16 KB and
  canvases (WebP, after the walk) as parts
  (at most 1,000, so that the event always fits),
  shadow roots open and closed as declarative templates, form state with a
  credential's value as eight bullets (and the worker masks a value typed
  into a credential field where the text, or an attribute that holds
  words, shows it as a word of its own, never in the markup), the scroll
  position, long runs past
  100 collapsed, elements never described as empty ones of their size, and
  budgets of 100,000 elements, 8 million characters (or what one
  upload carries, where the worker cuts a document still larger) and
  250 ms, past which
  it closes what is open and says so. The resources it uses are written as
  `../w/<scheme>/<host><path>`, which the event's resource map gives the
  stored body of, through redirects, by each URL the page asked for, as an
  @import or a font only a stylesheet names, with the URL a redirect led to
  (`final`), which a stylesheet's own relative URLs resolve against. At
  most 8 frames are taken in, the top frame, those on its site, those a
  person clicked or typed in and those shown at 200 by 100 pixels or more,
  asked through `chrome.scripting` and
  stitched by their index paths in `window.frames`, never through the
  page; a frame of the server or one the exclude filter leaves out is not
  named. With snapshots
  on, stylesheet, font, image and media bodies are kept as blobs at any
  size, and the extension's database (version 5) keeps the map of them a
  snapshot names its resources from, which never names a body the browser
  could not write. Documents, parts and the page's stylesheets go to the
  server as blobs, documents without a `have`; a server that stops taking
  blobs is sent the events without their references (`_blobSkipped`), with
  a gap. Snapshots need a server with
  the `blobs` feature: the policy pins them off, `off: {"snapshots":
  "server"}`, on one without it or with uploading off, and the popup says
  so. The popup counts them while recording. The `snapshot-cost` browser
  test measures the walk on the fixture site's large pages, which
  docs/extension.md gives: a few milliseconds on pages with structure, 17
  to 24 ms for 20,000 cards, about 3 ms a thousand bare elements, and the
  walk stops within one step of its 250 ms however large the page.
- **Screenshots**, a switch beside Page snapshots: after each snapshot of a
  tab's top frame, or with snapshots off after each of its outlines, and
  once for Snapshot now and once for Stop, a
  `screenshot` event of what the tab showed, the debugger's
  `Page.captureScreenshot` as WebP at quality 60, of the visual viewport, at
  most 1,280 pixels across at one pixel per CSS pixel, only of the active
  tab of a window shown, at most one a tab every 2 seconds, 600 a capture,
  one not taken recorded with why. Screenshots are not masked, which the
  popup says beside the switch. They are blobs, uploaded without a `have`,
  and need the `blobs` feature as snapshots do.
- **Reload open tabs at Start**, a switch beside them: each tab open when
  recording starts, on the page sites, is reloaded once attached, so that
  its first page is recorded whole; only a page reached by typing, a
  bookmark, a search or a link is reloaded, and any other, as one a form
  submitted, even if the person reloaded it since, is loaded again at its
  URL, never submitted again. The policy pins it as `reloadAtStart`.
  With Page snapshots on and the switch off, the popup says the first page
  of each tab open is incomplete.
- **Console**, a choice under **Streams** in the popup and in Settings, Off
  by default and in every preset offered: **Browser messages** records the
  warnings and errors the browser itself logs in the pages on the page
  sites, as `log` events (docs/events.md): a request that failed and is
  not recorded otherwise, a deprecation, an intervention, a
  Content-Security-Policy violation, mixed content, with its level,
  source, text, the URL it is about and its line. The debugger's Log
  domain is enabled on every session of a recorded tab, its frames' and
  workers' included; never its Runtime domain, which pages can detect,
  so nothing a page's scripts log or throw is recorded. Not recorded
  either: what Chrome kept from before the tab was attached, which the
  domain repeats, what a page Chrome prerenders logs before it is shown,
  what an out-of-process frame or a worker the exclude filter leaves out
  logs, and the message of a failed request that is an entry.
  At most 10 a second a tab and 2,000 a capture, a `gap` saying what was
  over. With Mask credentials on, a message's text is masked as free text
  (the URLs in it as URLs, credentials written as `name=value` or
  `"name": "value"`, card numbers in groups, values typed into credential
  fields) and its URL as a request's, once the page agents have handed
  over the values typed before, as a request is. The policy pins it as
  `console: "browser"`.
- **Storage**, a switch beside it, off by default and in every preset
  offered: the pages' `localStorage` and `sessionStorage`, as `storage`
  events (docs/events.md), a baseline of each area and then each key set
  or removed and each clear, and the schemas of their IndexedDB databases,
  as `idb` events, their version, stores, key paths, indexes and how many
  records each holds, never the records, and a database deleted. Chrome
  refuses an extension's debugger the DOMStorage and IndexedDB domains, so
  the page agent reads them, from its isolated world, hooking nothing,
  never in a frame inside an element Never describe keeps out: a
  new file, `page/storage.js`, reads an area (at most 1,000 keys, a value
  over 1,000,000 characters by its length) once armed and then about once
  a second, less often where a read costs more, so that reading takes at
  most 0.4% of the page's main thread, once more as the page is hidden or
  goes, and at Stop; it opens each database without a version, for its
  stores, then counts each store in a read-only transaction of its own,
  counting at most 10,000 records, since Chrome counts by walking them and
  holds the page's writes to the store meanwhile (a store holding more is
  said to), a second after the document has loaded, at Stop, and when the
  debugger's Storage domain says the page's list of databases changed
  (the top frame's storage key from `Storage.getStorageKey`, Chrome 142's,
  or `Storage.getStorageKeyForFrame` before it; a tab whose databases the
  debugger cannot track, for any reason, is an `untracked` gap of `idb`
  events), in the lowest armed frame of each origin of a tab alone; it lets a
  database go at once when the page upgrades or deletes it. The worker,
  in a new file, `activity.js`, records local storage once per origin
  whichever tabs see a change, splits a baseline larger than one event,
  records a value over 8 KB by its length and digest, or as a blob for a
  capture whose bodies are stored once, at most once a minute a key and
  while the local queue of blobs has room, and records at most 50 events a
  second a tab after a burst of 100, and 10,000 a capture, and tells
  apart at most 500 areas and 50 databases an origin, a `gap` naming the
  kinds left out of each. With Mask
  credentials on, a value is masked whole when its key names a
  credential, when it is a card number, and when it is any state a
  credential field held, as typed, however short, as a page that stores a
  field at each input leaves: the page agent keeps every value a
  credential field of its document held, and one already in a field at
  Start or filled in by a password manager, for the document's life, and
  masks by them before it sends what it read, a value that is one whole
  as it is, URI-encoded, JSON-escaped or as `JSON.stringify()` writes it,
  quotes and all, and one inside in every form the masker finds them in a
  request body (URI-encoded, in a form's or a query's field, in JSON with
  its escapes, in XML), so that a restart of the service worker loses
  none, and a value still holding one of 6 characters or more as typed
  where the masker reads none, as XML inside a JSON leaf, whole;
  otherwise leaf by leaf as a request body is, a JSON string by what it
  holds; keys as free text. On the page's main thread, the agent first
  looks at a value's escapes, in one pass, and hands the masker only a
  value that holds a typed value as it is or an escape that could read as
  part of one, and masks by those values alone, leaving the names of
  credentials and card numbers to the worker: JSON, markup, forms and
  URLs full of escapes cost a page that look, not the masker. Values stored under other names,
  sign-in tokens among them, are kept, which the popup says beside the
  switch. Storage alone registers the agent, which records no action
  then. The `background-stream` browser test measures what reading costs,
  which docs/extension.md gives: a median of 1.5 to 2.1 ms a read of
  1,000 values of 1,000 characters, 0.13 to 0.20% of the main thread, on
  a Mac; on a page with a password typed before Start whose three values
  of 200,000 characters full of escapes it writes again at each change,
  one holding the password, the masker for that one alone, 9.8 to 22 ms a
  read, and 0.53 to 0.59% of the main thread; and each count of the agent's holding its store as long for
  500,000 records as for 20,000, a median of 2.0 to 3.5 ms there, where
  Chrome's own count of 500,000 records takes 114 to 236 ms; on a GitHub
  Actions Linux runner, where Chrome counts them in 12 ms, the agent's
  count took 6.3 ms. The policy pins it as `storage: "changes"`.
- With **Storage** on, cookies say what Chrome says of them: the cookies a
  request sent gain `domain`, `path`, `expires` (an ISO date; none for a
  session cookie), `httpOnly`, `secure`, `sameSite` and `partitionKey`,
  from the cookies Chrome reports with the request; those it withheld go
  in `request._blockedCookies`, with their attributes and `_blocked`, its
  reasons (`["NotOnPath"]`), never their values; the cookies a response
  set gain `sameSite`, `partitionKey` when partitioned, and `_blocked`
  when Chrome refused to store them (`["SameSiteNoneInsecure"]`). Their
  values follow **Redact cookies and auth headers**: with it on, the
  cookies keep their names and attributes, their values `[redacted]`.
  Without Storage, cookies are recorded as before.
- `netcapture events` and `timeline`, and the web UI's Timeline, print the
  background stream's events by what they say: a browser's message by its
  level, source, text, URL and line; a storage change by its area, what
  changed, the key and its value, masked or by its size, and the origin;
  a schema by its database, version, stores and records. They take no
  requests in a timeline by when those started, but a browser's message
  names the request it is about (`req`), which the timeline lists under
  it as `exact: log`.
- `netcapture snapshot <id> <ref>` writes a snapshot, named or the next one
  after an event or a request in its tab, as a folder that opens from disk:
  `index.html`, the frames' documents in `s/`, every resource, stylesheet
  part and canvas image in `r/` by digest, each stylesheet's own URLs
  resolved against where it was served from, past its redirects, as a
  browser resolves them, `urls.json` and `missing.txt`,
  every document with a Content-Security-Policy of its own, first in its
  head, and none of the page's `<meta http-equiv>`, so that nothing loads
  from the network or runs. What the snapshot names that its
  capture did not store is looked for in the project's other captures
  through the reports' cache, whose digests now name the assets each chunk
  stored as blobs (so cached digests are read again once); `--urls
  original` writes a copy with the real URLs, for reading.
  `netcapture screenshot <id> <ref>` writes a screenshot's WebP. Both check
  every blob against its digest, and need the `events` and `blobs`
  features. `events` and `timeline` print a snapshot by its title, nodes,
  size and what it followed, a screenshot by its size, and one not taken
  by why. `cli/lib/snapshot-folder.mjs`, `cli/lib/css-urls.mjs` and
  `cli/lib/zip-store.mjs` have hand-written `.d.mts`.
- The web UI's capture view has a Snapshots tab for a capture that recorded
  snapshots: it lists them, **View** shows one in the snapshot viewer, and
  **Download folder** saves one as a ZIP of the folder `netcapture snapshot`
  writes, on a server that serves `view=blob`, every blob checked against
  its digest.
- The application shows a recorded page without running it, the safe
  snapshot viewer: `GET /view-token` gives the web UI, with the secret, a
  token for one snapshot event, and the routes under `/view/<token>/` serve
  that event's documents, its parts and the stylesheets, images, fonts and
  media of its resource map, and nothing else, each with a sandbox
  Content-Security-Policy that lets it load only the token's own paths, and
  all but a document as attachments, so that an SVG opened by itself is saved,
  not shown with its links. View
  frames one in an `<iframe>` with an empty sandbox, at the viewport it was
  recorded with, scaled to the width there is, opened where it was scrolled
  to, with a switcher for the frames stitched into it. A token is an HMAC
  under an HKDF of the secret, holds nothing of the secret, lasts 15 minutes
  and reads only, and a new secret revokes every token, as deleting a capture
  ends those for its snapshots, within a minute on another instance. A
  stylesheet past 5 MB is served as recorded. It is the application's, and no
  part of the protocol: the reference server has none, and answers both
  routes with `404`.
- A Timeline event's panel shows the nearest screenshot, read with the
  secret, typed as a WebP by the page and shown from a `blob:` URL revoked
  with the panel, and the nearest snapshot to view, on a server that serves
  `view=blob`, and says so on one that does not.
- `NETCAPTURE_VIEW_ORIGIN` serves the snapshot viewer from a second hostname,
  as defence in depth: a page may frame it, and the handshake names it in the
  new optional `viewOrigin`, which `netcapture verify` requires to be an
  origin when it is there. A client that does not know it ignores it.
- The extension's check for the server's own origin is a set of origins that
  takes in the handshake's `viewOrigin`, so that nothing is recorded there
  either: no tab attached, no agent, no frame, worker, request or WebSocket.
  What a handshake said is kept for the next Start, which with no word from
  the server in the last 10 minutes waits up to 3 seconds for its handshake
  before attaching anything; an origin named only later has its tabs let go
  and what was recorded there taken out of the queue.
- `netcapture index` prints a capture's policy before its requests, as
  `policy: Network only · bodies text ≤2M · credentials masked · cookies kept`, or
  `policy: not recorded (bodies text)` for a capture without one, and
  `netcapture list` prints each capture's preset. What another client wrote
  into a policy is escaped as `timeline` escapes what a page wrote, and
  quoted unless it is one word.
- Chunk views, on both servers: `view=chunks` lists a capture's chunks with
  the stored sizes of their entries and pages, from one listing, and
  `view=chunk&seq=<n>` returns one chunk's entries and pages as stored. A
  reader can fetch only the chunks it has not read, or whose sizes have
  changed, instead of the whole HAR. Both are listed in the handshake's
  `views`, and the conformance suite checks them under `chunk views` when a
  server lists them.
- Reports across a project's captures, computed by the CLI from the
  captures' facts, which need nothing new of a server
  ([docs/export.md](docs/export.md)). `netcapture endpoints` lists a
  project's API endpoints by origin, their paths templated by the shapes of
  their segments (`/api/orders/{orderId}`), by three or more siblings whose
  responses agree, and by rules, with their calls, statuses, captures and
  the screens they were called from; `--types all` adds documents and
  static files. `netcapture endpoint "GET /api/orders/{orderId}"` prints one
  whole: its parameters with their types and masked examples, where each
  value it was sent came from (`← POST /api/orders 201 $.order.id (9/14)`,
  `← GET /account 200 html meta csrf-token`), its request body, the shapes
  of its responses by status, and evidence that `entry` reads. `netcapture
  channels` lists the WebSockets and event streams, their messages by
  direction and discriminator (`recv event=cart.updated`), with their
  shapes. Each takes `--project` (not needed for a server's one project),
  `--capture`, `--origin`, `--refresh`, `--max-body` and `--format json`,
  which prints the `netcapture-inventory/1` document, its keys sorted, the
  same bytes for the same captures. `--file <path.har>` reports on a local
  HAR with no server.
- `netcapture screens` lists a project's screens, the pages a person saw,
  by origin and the template of their top-level document's URL, a hash
  route (`#/orders/42`) and a query parameter that routes them
  (`?page=edit`) included, each with its title, how often it was visited,
  its first form and how many links and buttons it offers
  ([docs/export.md](docs/export.md#screens)). `netcapture screen "GET
  /admin/posts/{postId}/edit"` prints one whole: its forms with their
  fields, a `_method` override and the names of their CSRF fields, never
  their values; its links by the template of their target and their query
  names; its buttons and clickable anchors with how often each was
  clicked; its URL attributes; what it called, opened and loaded, a
  script's or a stylesheet's source map included; its latest outline,
  snapshot and screenshot; and evidence. They are read from the HTML of the
  pages' top-level documents, never a frame's or a redirect's, in a capture
  of release 1.0.0 and a HAR of another tool too, with a
  hand-written tokenizer that is linear in the size of the body, through
  the `data-nc-*` attributes of a DOM snapshot, an HTML body that is one
  and the document of each snapshot event of a top frame, read from its
  blob with `view=blob` within `--max-body`, so that a single-page app's
  route shows the forms, links and buttons its script drew, from
  outlines, and with page activity from navigations, a single-page app's
  routes included, clicks and submits; `screens` says how many were read
  from page HTML, from snapshots alone and from page activity alone. What
  a page wrote is masked and printed quoted and escaped. `endpoints
  --format json` names a static file's `sourceMaps`. The reports' digests
  are of algorithm 5, and those cached before are read again once.
- `netcapture coverage` says what a project's screens offered and its
  captures never did ([docs/export.md](docs/export.md#coverage)): links
  never followed, by the template of their target and the names of its
  query, so that `?page=2` that no visit carried is a page never seen;
  forms, a submitter's other action, and the requests a framework's
  attribute makes (`data-method=delete`, `hx-post`) never sent; fields of a
  form that no request of it sent; buttons and clickable anchors of a
  screen on which no click of their role and name was recorded, from its HTML and
  its outlines, listed once for a page and the routes that show it; and
  downloads never fetched. Logouts, links to other sites, `mailto:` and
  `tel:` are counted as skipped, and a target or a button that deletes is
  marked `⚠ destructive`, never suggested. What was clicked is known only from
  captures that recorded page activity (Light, Standard and Full site), on
  their page sites, and `coverage` says so when none did. `coverage
  --resources` lists instead, by screen, what its snapshots named, in their
  documents and stylesheet parts, that no capture of the project stored,
  and the source maps its scripts and stylesheets name that none fetched,
  each with why: loaded before Start, the body unavailable, too large, a
  redirect without a target, a lazy image that never loaded, a source map
  never fetched, or what else became of its fetch, its URL masked, here
  and in each screen's `references`, which `screen --format json` gives.
- `netcapture export --format openapi` writes one origin of a project as an
  OpenAPI 3.1.0 document: its path templates with their parameters, JSON,
  form and multipart bodies, responses by status with a redirect's
  `Location`, GraphQL and JSON-RPC operations under
  `x-netcapture-operations`, security schemes inferred from names only, and
  `x-netcapture` with calls, screens, data flows and evidence on each
  operation. Examples and enums, which are recorded values, are left out
  unless `--examples masked` asks for them.
- `netcapture export <id> --format wacz` writes one capture as a WACZ 1.1.1
  file, which ReplayWeb.page opens offline to click through its pages as
  they were recorded ([docs/export.md](docs/export.md#wacz)). The CLI writes
  it itself, with no dependency: its own ZIP writer, WARC/1.1 records of
  each response and its request with their SHA-256 digests, a CDXJ index
  that keys a POST or a PUT by its body as ReplayWeb.page looks it up, the
  pages loaded with GET, each at its own document, a capture of release
  1.0.0's too, the capture's metadata, policy and events, and a
  datapackage with every file's digest. A revalidated `304` with its body is
  written as the `200` it stands for; a text body is written as UTF-8, a
  binary one as its bytes. What a replay tool would read wrongly, as a body
  that was not kept, a failed request, a preflight or a beacon, is listed in
  `netcapture/skipped.jsonl` with why, instead of written, and so is each
  event stream, its handshake and segments as one line. A WebSocket whose
  handshake was answered, its segments joined or recorded as one entry, as
  release 1.0.0 and Chrome DevTools record one, is written as its
  handshake's response and request at the `http(s)://` URL it was made
  to, the response marked `WARC-Truncated: payloadNotAvailable`, and a
  `resource` record of its frames at its `ws(s)://` URL,
  `application/jsonl; format="cdp"`, a line `{ts, type, opcode,
  payloadData}` a frame across its segments, `ts` null for release
  1.0.0's, which is no time of day, one cut short flagged `truncated`, one
  left out to fit an upload `dropped`
  (provisional, after IIPC's proposal #115), which ReplayWeb.page serves
  but does not play back. Each DOM snapshot of a top frame is a `resource`
  record of each of its documents at `urn:netcapture:dom:<url>`, its
  resources named by their absolute URLs again, so that a replay tool
  answers them from the archive, its stylesheet and canvas parts put back
  as `data:` URLs and its frames' documents records of their own at
  `urn:netcapture:frame:<path>:<url>`, which the top one names, its links
  left inert; the text the latest snapshot of a page showed is that
  page's `text` in `pages.jsonl`, which ReplayWeb.page searches, and the
  first screenshot of each page its thumbnail, at `urn:thumbnail:<url>`.
  Snapshots and screenshots are read with `view=blob`, from a server that
  serves it, each checked against its digest; a local HAR holds none, and
  the summary says so. By default
  it leaves out cookies, authorization and other secret headers, masks
  the credentials a person types in requests and in the frames a page
  sends again, their URLs, headers and
  bodies, but not the tokens a server issued, leaves what was typed out
  of the events, and the snapshots out, of a capture recorded with Mask
  credentials off, and leaves
  out storage and log events
  (`--secrets keep` and `--events all` keep them, and say the file is then a
  credential); the `x-netcapture-secret` header is never written. It reads
  the capture through the chunk views, every body a chunk view gives as a
  blob reference from its blob, whatever its type, else its HAR download a
  piece at a time, or a local HAR with `--file`, writes as it reads, and
  gives the same bytes for the same capture under `SOURCE_DATE_EPOCH`. `--out -` writes it
  to standard output. CI checks the files it writes with py-wacz's `wacz
  validate` and `warcio check`, and opens two in ReplayWeb.page 2.5.3,
  one of them of a Full-site capture the extension made in real Chrome,
  fetched from the npm registry and checked against its integrity, never
  a dependency (`npm run test:replay`), in jobs of their own that do not
  block a merge.
- `netcapture export --format bundle --out <dir>` writes a project's
  rebuild bundle ([docs/export.md](docs/export.md#bundle)): a folder for
  each screen with the screen whole, the endpoints and channels it called
  and the files it loaded, its latest outline as `outline` prints it, its
  latest snapshot as `snapshot` writes it and its latest screenshot; each
  origin's OpenAPI document, named by its scheme and host; the channels; coverage with the resources
  never stored; the scripts and stylesheets the captures stored, each
  known by Chrome's type of it, or by its MIME type in a HAR of another
  tool, which gives none, by their URLs' paths, a query told apart by a
  hash, as is a path that is also another's directory, the other assets stored as
  blobs by digest, and `urls.json` naming each file's URLs and capture.
  It reads blobs with `view=blob`, every one checked against its digest,
  and bodies kept in entries from the chunk that holds them, each chunk
  once, with `view=chunk`, or with `view=entry` from a server without
  chunk views; with `--secrets strip`,
  the default, it leaves out the outlines and snapshots of captures
  recorded with Mask credentials off. From `--file`, the reports, the
  scripts and stylesheets the HAR holds, each written as it is read, and
  the outlines its `log._events` hold. The reports' digests name where
  each script's and stylesheet's body is.
- `--rules <file>` tells the reports what a project's traffic does not
  show: `path /posts/{slug}`, `literal /posts/archive`, `split POST /rpc by
  body:$.method`, `route /index.php by query:page` and `ignore origin
  metrics.example.com`, each matched by an optional method and origin, and
  `attr data-bs-target opens #id`, which tells the reports what a
  framework's attribute makes of an element, adding to the table of those
  they know (`cli/inventory/conventions.json`): Rails' `data-method`,
  htmx's `hx-*`, Turbo, Bootstrap, Alpine.js, Vue, Livewire, Stimulus and
  AngularJS. A rule that cannot be read is an error naming its line.
- The reports read a capture through the chunk views when a server lists
  them, else its HAR download a piece at a time, so that no capture is held
  whole, and keep each chunk's digest in a cache under
  `$XDG_CACHE_HOME/netcapture` (`~/.cache/netcapture`), private to its user:
  a project read again costs its listing, and a capture that grew only its
  new seqs and those of the 30 minutes before them. A digest keeps facts,
  values only as a few masked examples, and where a value came from, never
  the value, and the cache keeps the URLs a later seq is compared with, as
  a redirect's `Location`, by their templates and query names only. A body
  that a chunk view gives as a blob reference is read from its blob with
  `view=blob`, on a server that lists it, and checked against its digest,
  so the reports lose no body on a server that stores large bodies once; a
  body polled again is read once, the last 32 MB of bodies read kept, and
  a chunk's entries are digested as their bodies come, a few at a time; of
  a script or a stylesheet within `--max-body`, only the last 1 KB of its
  blob is kept, where it names its source map; a
  blob the server lacks, or one longer than its reference says, is a body
  not seen, and a blob whose bytes do not hash to its digest is an error.
  At most 4 requests are in flight, and a `429` or `503` is sent again
  after its `Retry-After`. `netcapture cache` says what the cache holds and
  `cache --clear <project>|all` removes it, `rm` removes a capture's, and
  `status` names it. `npm run test:compat` also
  runs the reports against release 1.0.0's reference server.
- The conformance suite checks that a server accepts a `start` and a `chunk`
  with a field it does not recognise, and that the field does not reach the
  index, under the heading `unrecognised fields`. Version 1 has always
  required servers to ignore such fields, which is how it grows, but earlier
  versions of the suite did not test it.
- docs/protocol.md has a compatibility table: what extensions, CLIs, servers
  and conformance suites of 1.0 and of later releases do together.
  `npm run test:compat` also runs this checkout's conformance suite against
  release 1.0.0's reference server, where only the `v1 clarifications` fail,
  and the capture its 1.0.0 CLI reads now carries a policy.
- `netcapture verify --assume <section>` runs a section for an optional
  feature or view that the server does not list yet (`policy`, `events`,
  `chunks`), and a run that passes names the features and views it
  exercised, as in `(features: policy, events; views: chunks, chunk; ui)`. An unknown section, or
  `--assume` without one, is a usage error, so that a run never passes
  without a section it was asked for.
- **Mask credentials**, a setting that is on by default: the extension
  replaces the passwords, one-time codes, card numbers, card security codes,
  PINs, security answers and seed phrases that a person types with
  `[masked:<reason>]` before an entry is stored, so they never reach its
  queue, the server or **Save .har**. Values are recognised by the name they
  are sent under, in request URLs, query strings, headers (Basic credentials
  are encoded again as `user:[masked:password]`), JSON, form, multipart, XML
  and GraphQL bodies (a multipart file part of a type of text, such as a
  Blob of JSON appended to a `FormData`, as a body of that type), and the
  WebSocket frames a page sends; card numbers by
  their brand prefix and Luhn check, whatever their name. A value is read as
  the server reads it: through JSON's escapes and percent-encoding, and in
  XML with its references decoded (`&amp;`, `&#38;`, `&#x26;`) and an
  element's CDATA sections joined with the text around them. A body of a
  text type in a legacy charset, which Chrome hands over as bytes, is read
  byte by byte. Every URL a request
  carries is masked, `:path`, `Referer`, `Location`, `_initiator` and page
  titles included, so a login form sent with GET leaves the password nowhere.
  Only the masked values are replaced: every other byte stays as sent, and
  `bodySize` and `Content-Length` give the masked length. Each entry lists
  what was masked in `_masked`. Cookies and machine-issued tokens are not
  masked, nor are response bodies by these rules. The extension source has a new file,
  `mask.js`. A capture's policy says whether credentials were masked
  (`maskCredentials`) and, when they were, by which version of the rules
  (`maskRules`), so that an entry without `_masked` reads as one in which
  nothing was found; `netcapture index` prints `credentials masked` or
  `credentials not masked`. A capture begun by 1.0.1 and resumed after the
  update masks from then on, and a policy pinned for it says credentials
  were not masked.

### Changed

- An entry larger than the server accepts in one upload, as a body kept
  under a cap of 10 MB, 32 MB or No limit can be, is measured before it is
  sent, against the limit the handshake or a `413` since gave, and sent
  without its bodies, marked `_bodySkipped: "too-large-for-server"`, rather
  than refused first. On Vercel, the platform's own `413` for such an entry
  named no limit and halved the batch size for the rest of the capture. An
  entry that fits on its own goes alone when the page details and events
  waiting would not fit beside it, rather than being sent with them and
  losing its bodies to the `413`, or to the measure before the send.
- Settings keep what captures record as one record, which settings of
  release 1.0 are read into once, and which writes the two settings of 1.0
  back with every change, for a rollback: the largest body at most
  2,000,000 bytes, and never no limit. Largest body to keep is a choice of
  1 MB, 2 MB, 10 MB, 32 MB or No limit, where a blank or 0 used to become
  2,000,000 bytes without a word, and no limit could not be had.
- The extension asks the server what it accepts and offers while it attaches
  the tabs at Start, rather than after, and uploads nothing of a capture,
  its `start` included, before the server has answered. A capture whose
  server did not answer asks again before each upload, while recording too,
  where 1.0.1 asked again only after Stop, and keeps what it recorded in the
  browser meanwhile: until the server answers, the extension cannot tell
  whether it keeps a policy, or what size of chunk it accepts. A server that
  answers without saying, as one that does not implement the question does
  with a `404`, has answered and offers nothing; a network error, a timeout,
  a `5xx` or a `429` is no answer.
- Request URLs, headers and bodies, and the WebSocket frames pages send, are
  recorded with credentials masked by default (see **Mask credentials**
  above): the body of a login request, which was recorded as it was sent, is
  masked. The popup says so once to a profile that recorded with an earlier
  version, and Settings can turn masking off.
- Stop answers once the tabs are detached and what was recorded is queued.
  The upload of what is left, and the capture's `finish`, run afterwards,
  under the keepalive, and a new capture can start meanwhile. Stop ran the
  final upload and `finish` inside the popup's request, and against a slow
  server with a long queue that could take long enough for Chrome to end the
  service worker, which it does to an event running for more than five
  minutes. A service worker restarted during that upload goes on with it and
  attaches no tab; one restarted while Stop was detaching the tabs finishes
  the Stop, where it would have resumed recording.
- Start no longer waits for, or discards, what an earlier capture could not
  upload. Each capture's entries are queued apart, with the server and
  project it was recorded for, and go on uploading there while the next
  capture records. Start used to upload them first and, when that failed,
  refuse to begin until they were uploaded or Start was clicked again to
  discard them.
- Entries left waiting after Stop are uploaded on their own: the extension
  tries again 30 seconds later, then twice as long after each attempt that
  fails, up to 15 minutes apart. Only Push now and the next Start used to
  upload them. The popup lists every capture with something waiting, with
  **Save .har** and **Discard**, which takes a second click.
- A capture is finished on the server once everything it recorded is
  uploaded. A Stop that could not upload everything sent `finish` anyway,
  and again once the rest was uploaded.
- A chunk sent again, after a timeout or a service worker restart, carries
  the same entries and pages as the first time. It used to take whatever was
  queued by then.
- **Save .har** puts its file together from parts, an entry at a time, in the
  extension's offscreen document, and hands Chrome's downloads an object URL
  of it, where it made the whole HAR one string, and a data URL of that in
  base64: what a capture holds in this browser is no longer bounded by the
  longest string Chrome holds, about 512 MiB, nor held three times over in
  the service worker's memory while it is saved. The document, and the
  file, stay until Chrome is done reading it, also when the service worker
  restarts while the Save As dialog is open.
- The extension's IndexedDB queue is version 4, keyed by capture, with page
  activity queued beside the entries, and the bodies kept as blobs for a
  server with the `blobs` feature. What 1.0.0 and 1.0.1 left queued is
  kept, and assigned to its capture, when the extension is updated. Going
  back to 1.0.1 afterwards is not supported: it cannot open the new version.
- A binary request body (one that is not valid UTF-8), such as a file
  uploaded with `fetch()` or a protobuf or gRPC-web message, is stored as
  base64. It was stored unmarked, as base64 or with one character per byte,
  and could not be told from text. `search` matches the text as stored, so it
  no longer finds ASCII inside such a body, which it found when the body was
  stored one character per byte; base64 response bodies already behaved this
  way.
- The extension declares that it needs Chrome 125 or later
  (`minimum_chrome_version`), which it already needed: it records
  out-of-process frames and workers through the debugger's flat sessions, new
  in Chrome 125. An older Chrome now refuses to load it.
- The conformance suite checks `view=projects` only when a server lists it in
  `views`, as it is optional, and reports it as skipped otherwise.
- `view=index` and `view=search` are streamed, on both servers: each chunk's
  rows are written into the response as it is read, rather than the whole
  result being built first. A capture of more than 12,000 entries reads
  without the server holding its index, and within Vercel's 4.5 MB limit on
  responses that are not streamed. Their totals (`count`, `scanned`, `hits`)
  now follow the rows in the JSON.
- **Text only** keeps the bodies of more types of text, which it skipped as
  `binary`: scripts served as `application/x-javascript` or
  `application/ecmascript`, every type with a `+json` or `+xml` suffix (such
  as `application/problem+json`, `application/manifest+json` and
  `application/atom+xml`), newline-delimited JSON (`application/x-ndjson`),
  and a body of no type at all, up to 64 KB, when its bytes are UTF-8 text.
  Chrome hands such a body over as base64, and one of newline-delimited
  JSON too; both are kept as text.
- A response that revalidated a cached one is recorded as the `304` the
  server sent, with the body Chrome kept and its type in
  `content.mimeType`. It was recorded as the `200` Chrome reports for it,
  with the `304`'s headers, which have no `Content-Type`.
- A capture's pages are titled with their documents' titles, as the tab
  shows them once the page's head has been read, at `DOMContentLoaded`, or
  at once for a page restored from the back/forward cache. They were titled
  with their URLs, as a page whose document has no title still is: Chrome
  titles such a document with its URL as it shows URLs, without `http://`
  and with escapes decoded (`localhost:3000/login?password=päss%21word`),
  which is no title, and so is not taken for one. A title is masked as a
  URL is, the credentials of a query string in it, whatever comes before
  it, a host and a port included, and clipped to 300 characters. It is
  read only from a document whose URL the URL filters let through: one
  **Only record URLs matching** leaves out keeps its URL.
- A tab open when recording starts, on a URL the URL filters let through,
  gets a page of the capture at once, a baseline page marked
  `_baseline: true`, titled as the tab shows it, and its requests are filed
  under it until it navigates. Such a tab had no
  page until then, and its requests none. With **Actions** on, its
  `navigate` event, how `existing`, names that page.
- A WebSocket is recorded as it happens, as a handshake entry
  (`_segment: 0`), filed when the handshake completes, with the request and
  response headers Chrome reports for it, then segments (`_segment: 1, 2,
  ...`) of the frames since the one before, each filed 10 seconds after its
  first frame, at 500 frames or 256 KB of them, and at the close or Stop.
  Readers join them by `_requestId`, and `netcapture entry` prints any of
  them as the whole socket, on a server with the events feature, whose
  index rows name requests, so that `fields`, which lists a value sent over
  a socket under its handshake row, leads to the frame. A socket was one
  entry, filed only when it closed or at Stop, with no headers, so a socket
  open for long sat in the service worker's memory and could make an entry
  too large to upload. A socket that fails before its handshake completes
  is one entry of status `0` with Chrome's error in `_error`, where it was
  `101`: Chrome's words, up to the first value its message quotes, which
  can be the server's response headers as they were sent; the error frame
  keeps the whole message.
- A WebSocket frame larger than 65,536 bytes is clipped to them and marked
  `_truncated: true`, with its length in `_bytes`; a binary frame's base64
  is clipped to whole bytes. A frame over 64,000 characters had
  `…[truncated]` appended, which made a binary frame's base64 undecodable.
- The messages of a page's `EventSource` (server-sent events) are recorded,
  in `_eventSourceMessages`, as `{time, eventName, eventId, data}`, as a
  WebSocket's frames are: its request is its handshake entry, filed once its
  response has come and without a body, and its messages go in segments
  until the stream ends. They were not recorded, and the request was filed
  only when the stream ended.
- The CLI is a directory of modules: `cli/netcapture.mjs` runs the commands
  in `cli/commands/`, which share the modules of `cli/lib/`. It is run from a
  clone or through `npm link`, as before, and every command takes the same
  arguments and prints what it printed.
- `cli/lib/normalise.mjs`, a shared reader of a capture's entries, reads
  them as a reader means them: a live channel's handshake entry and
  segments joined by `_requestId` into one, as release 1.0 recorded a
  socket, with each frame an upload left out as `{"_dropped": true}` in its
  place, so that a frame is where value links and `_masked` say it is, and
  a `304` with the body Chrome kept read as the `200` it stands for, with a
  `Content-Type` from Chrome's `mimeType` where the response has none.
  `netcapture entry` reads a live channel through it, and so does the web
  UI's Requests tab (see Added); the other commands show entries as stored,
  a channel's segments each as an entry of its own. docs/cli.md, under
  Reading entries, says how a script can read a downloaded HAR with it.
  Each module of `cli/lib` comes with a hand-written `.d.mts`, for the web
  UI.

### Fixed

- A write of a recorded entry, page or event to the extension's IndexedDB
  that failed, as when the disk was full, made every write after it fail
  too, unseen, for the rest of the capture: the writes go one after another,
  and each waited for the one before to succeed. Now a failed write is
  tried again, up to three tries in all, and the writes after one that
  failed on every try get one try each until a write lands, so that a
  failure that lasts does not hold the queue up. One that fails loses only
  what it was for, and recording goes on: the popup says how many of the
  capture's requests, pages and events this browser could not keep, and
  what failed them, and the service worker's console logs each.
- Both servers, with filesystem storage, flush a file to disk before they
  rename it into place, and its directory after. A capture's files were
  renamed into place unflushed, so a crash or a power cut shortly after an
  upload, on a filesystem that can write the rename before the data, as
  ext4 does for a new file and XFS does, could leave a chunk or a capture's
  metadata empty after the extension had been told it was stored, and had
  discarded its own copy.
- A document the **Never record URLs matching** filter leaves out has a page
  of the capture with an empty title. Its page was titled with its URL, so
  the URL of a page the filter was to keep out was uploaded all the same.
  What its tab requests that the filters let through is still filed under
  it, as when a single-page app's sign-in view moves on within it to views
  that are recorded.
- `netcapture index` and `search` print a request's URL as it is only when
  it is printable ASCII with no space, its error only when it is printable
  ASCII, and its method and status only when each is a single word, as
  they print what Chrome and the extension write; anything else quoted,
  with control characters and terminal escapes written out, and clipped.
  They printed them as stored, so an imported HAR could send escape
  sequences to the terminal, or text that passed for the CLI's own.
- The CLI gives up a request that reads from the server when the server
  sends nothing for 60 seconds while it waits: the head of its answer, or
  the next piece of its body. The reports and `export` send it again, as
  they send one that does not connect, and say when a HAR download stopped
  halfway; the other commands stop with an error. Such a request had no time
  limit, so a server that never answered, or stopped sending, kept the CLI
  waiting for ever.
- The CLI prints a server's refusal with its control characters and
  terminal escapes written out, and says that an answer the listing,
  `view=entry` or the reports' reads expected as JSON is not JSON without
  quoting it. Both were printed as sent, the second in a stack trace that
  quoted the start of the answer, so a server, or a proxy in front of one,
  could send escape sequences to the terminal.
- With **Tabs** set to the active tab, Start records the active tab of the
  window whose toolbar popup was used. It took the active tab of the last
  focused window, which is the same window when the popup is opened with a
  click, but not when another window took the focus since, as under
  automation.
- An upload batch is measured in bytes, as a server counts a chunk, and page
  details count towards it. Measured in characters, a batch of non-ASCII
  text came to as much as three times what the server counts, and was
  refused as too large and halved before it got through. Every chunk also
  carried every page detail still queued, uncounted, so with enough of them
  queued, as after a long outage of the server, every chunk was refused and
  nothing more was uploaded.
- A page's `onContentLoad` and `onLoad` are its own. An out-of-process
  frame fires DOMContentLoaded and load of its own, and those replaced the
  page's, so a page with a cross-site iframe could report the frame's times.
- A chunk that cannot be read breaks off the HAR download, `view=index` and
  `view=search`, on both servers, and `view=entry` past it is an error. Such
  a chunk was read as empty, as was a pages file, so a storage failure such
  as a Vercel Blob 503 gave a response that looked complete: the download
  lacked the chunk's entries, and the index had a lower count, with every
  later row's `n` naming another entry. A chunk deleted while it is read, as
  when its capture is deleted, is still left out.
- The HAR download reads a capture's chunks only as fast as the client takes
  them, on both servers. The application read every chunk at once, and the
  reference server wrote each one without waiting for the client to take
  the last, so both held what a slow client had not taken yet, all of the
  capture for a slow one.
- Start and Stop repaint all of the popup with their answer, as do **Push
  now**, **Mark** and **Discard**. They repainted its title, counts and
  lists, and left the rest to the next refresh, up to a second later, so
  that after Start the project picker stayed enabled until then, and after
  Stop disabled. A refresh that began before an answer no longer paints
  over it with the state from before.

### Security

- Every response of the application carries a Content-Security-Policy,
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. A
  page runs only the scripts Next.js renders with its response's nonce, so
  that no other inline script runs, loads and connects only to its own
  server, and cannot be framed by another site (`frame-ancestors 'none'`),
  embed a plugin, set a base URL or send a form elsewhere; any other
  response, the API's and the extension's download among them, runs, loads
  and frames nothing. The API's own headers carry `nosniff` on both
  servers, which docs/protocol.md now asks a server for. The reference
  server's web UI carries nosniff, no Referer and a policy of its own,
  which runs only its one script and applies only its one style sheet, each
  named by its hash, and which no other site may frame; docs/protocol.md
  now asks this of a server's web UI. The web UI set no policy, sent a
  Referer, and could be framed by any site, on both servers; the
  application's now shows what recorded pages wrote, in the Timeline (see
  Added).

## 1.0.1 - never released, shipped in 1.3.0

### Fixed

- WebSocket entries are valid HAR. A socket that closed during a recording got
  a `time` of `null`; its start and frame times now come from the handshake,
  and frame times are seconds since the epoch, as in DevTools HAR exports,
  including for a connection that fails before its handshake.
- A WebSocket still open when recording stops lasts until Stop. It had a
  `time` of 0, with every frame after its end.
- Requests keep their wire headers, `Cookie` and `Set-Cookie` included, when
  Chrome reports those headers after the request has finished, as it does for
  many of the documents and fetches a page makes while loading. Such entries
  had only the headers Chrome reports before sending. Each hop of a redirect
  now gets its own wire headers, not the next hop's.
- The reference server closes the connection after refusing a chunk as too
  large. The rest of the refused body was left on it, so the next upload on
  that connection, the retry, was answered only after about 6 seconds.
- So does the application. It left the rest of a chunk sent without gzip, as
  clients other than the extension may send one, and the next request on
  that connection was answered only after about 6 seconds.
- Two writes of the same chunk at once, as when an extension resends a chunk
  whose acknowledgement was lost, no longer fail with `502` (application) or
  `500` (reference server), or leave a chunk that does not parse.
- A service worker restart just after an upload no longer reuses that chunk's
  sequence number, which replaced the uploaded chunk on the server.
- An entry larger than the server accepts on its own, such as a long-lived
  WebSocket, no longer holds up every entry recorded after it. It is cut down
  to the server's stated limit, and what was left out is marked on the entry.
- After a `413`, the smaller batch or the cut-down entry is uploaded by the
  same Stop or Push now. Stop left it queued and missing from the server
  until Push now, which took one click per `413`.
- A `413` from a proxy in front of the server is reported as "chunk too large
  for the server or a proxy in front of it", without naming the server's own
  limit, which evidently was not the one that applied.
- Entries that could not be uploaded by the time recording stopped are no
  longer lost. **Push now** and the next **Start** upload them to their own
  capture, and **Save .har** saves them to a file. Start discards them only
  when clicked a second time, and reports a failure to finish that capture.
  Entries left waiting by 1.0.0 are not uploaded, because 1.0.0 did not keep
  track of their project; Save .har keeps them.
- A capture started while the server was unreachable is no longer uploaded
  where nothing can read it. Its `start` was sent only once, so the server
  stored its chunks but did not list it and refused its finish as unknown.
  The start is now sent again before each upload until it gets through.
- Picking the next capture's project after Stop no longer changes the project
  the stopped capture is saved under by **Save .har**, or its waiting entries
  are uploaded to.
- A capture resumed after a service worker restart keeps the settings it
  started with, including redaction, body and URL filters, the server and the
  recorded tab, instead of picking up Settings changed since.
- Response bodies still being read when Stop is clicked are kept. Stop waits
  up to five seconds for them before it detaches.
- A Stop that reaches the service worker while it is resuming a capture after
  a restart is no longer dropped, which left the capture recording. Nor does
  it run alongside the resume, which went on attaching tabs and set the upload
  alarm again after Stop had cleared it. Start and Stop now run one at a time.
- A tab that loads or opens while a capture is stopping is no longer attached,
  which left the debugging banner up after Stop.
- A navigation's document is filed under the page it loads. It had no page
  for the first navigation after Start or after a service worker restart, and
  the previous page after that.
- A navigation's page starts when its document was requested, as in DevTools
  HAR exports, and not when Chrome committed it, after the document's
  response, and its `onContentLoad` and `onLoad` count from then.
  `onContentLoad` was always 0, and `onLoad` counted from it.
- Page ids stay unique across a service worker restart, so pages recorded
  after it no longer replace earlier ones.
- Tabs the extension already holds, after a service worker restart or when two
  tab events race, are no longer reported as attach errors and left attached
  after Stop. A tab whose attach went through is detached at Stop even if
  recording it failed.
- Stop detaches every tab the extension holds a debugger session on. A tab a
  restarted service worker had not taken over yet, or whose attach Chrome
  carried out only after Stop had detached, stayed attached after Stop.
- A tab Stop detached while it was still being set up is no longer reported
  as "could not be attached" with the reason "Detached while handling
  command.", a notice that stayed until the next Start.
- A tab created at `about:blank` and navigated afterwards, as automation
  tools open a new page, is attached before it navigates, so its first load
  is recorded. It was attached only once that load had begun, and missed its
  document. The docs now say that the first requests of other tabs opened
  while recording, such as one opened from a link or by `window.open()`, can
  be missed.
- A recorded page that gains another extension's frame, as password managers
  add, is no longer attached again at once after Chrome detaches it. That
  could keep the frame from loading, or leave a session Chrome answered no
  command on, losing response bodies without notice and staying attached
  after Stop. The tab is now listed with Chrome's reason, and Stop reports a
  tab it could not detach.
- A recorded tab that visits a `chrome://` page is no longer reported as
  "could not be attached" with Chrome's "Cannot access a chrome:// URL", and
  a tab refused on one page drops off that list once it is recorded on a later
  one, also after a service worker restart.
- With **Tabs** set to the active tab, that tab is recorded again once it
  loads a page Chrome lets the extension debug, after visiting a `chrome://`
  page or gaining another extension's frame. It was no longer recorded for
  the rest of the capture.
- The popup and the docs no longer blame DevTools for a tab that cannot be
  attached. The popup shows Chrome's reason on hover.
- A server that accepts the connection and never answers no longer holds the
  extension for good. Every request it makes is given up after a while: the
  handshake and the project list after 10 seconds, an upload after 30
  seconds plus the time its body takes to send at 256 kbit/s. That speed is
  halved for each chunk given up on, down to 32 kbit/s, so that a large chunk
  on a slower connection is uploaded on a later attempt. A chunk given up on
  is sent again later, nothing deleted. An unanswered upload held up every
  upload after it, and Push now.
- Uploads the 30-second timer starts while one is still under way are no
  longer queued behind it. While the server was slow or did not answer, they
  piled up, and Stop, Push now and the next Start waited for every one.
- Stop detaches the tabs at once while a Start, or a resume after a service
  worker restart, is still waiting for the server. It waited for them, for
  good when the server never answered, with every tab still attached.
- A tab whose page shows a dialog, such as `alert()`, when recording starts
  no longer keeps the tabs after it from being attached, or keeps Start, and
  the popup's button, waiting until the dialog is closed. Chrome answers
  nothing on such a tab until then. Start now goes on after five seconds at
  most, and the tab is recorded once its dialog is closed.
- The extension tests fail when an asynchronous check fails, and `npm test`
  also runs the upload queue, service worker, concurrent-write and
  oversized-chunk tests. CI runs the last two against the application too.

### Security

- A project or capture id made only of dots, such as `..`, is refused with
  `400` on every route, by the application and the reference server. The name
  pattern admitted such names, and they were used as path segments: with
  filesystem storage a request with the secret could read, write and delete
  outside the capture it named, and
  `DELETE /api/captures?project=..&id=captures` removed every project's
  captures, and the data directory with them when nothing else was in it. On
  Vercel Blob such a name could read another capture than it named. Every
  storage path and key is now also checked to stay inside the capture it
  names. The protocol reference states the rule as a clarification of
  version 1, `netcapture verify` checks it under "v1 clarifications", safely
  against a server that does not follow it yet on some routes or on all of
  them, which `npm test` checks against a stand-in for each, and
  `SECURITY.md` has a note for the implementers of other servers. The
  extension turns such a project name into `default`, as it does an empty
  one. Objects stored on Vercel Blob under such a name by 1.0.0, if any, are
  no longer listed or read; delete them from the Blob store. With filesystem
  storage, captures stored by 1.0.0 under a project made only of dots, such
  as `captures/.../`, are no longer listed either, since no request can open
  or delete them; move them to another project's directory or delete them on
  disk.
- The extension never records the value of the `x-netcapture-secret` header,
  which carries a netcapture server's secret. A recorded tab with the
  server's web UI open sent it with every request, and the capture kept it in
  plain text: **Redact cookies and auth headers** did not cover it. It is now
  replaced with `[redacted]` in requests and responses, as is any header whose
  name contains it, whether redaction is on or off. If you recorded with 1.0.0
  while the web UI was open, rotate the secret.
- The extension no longer records the netcapture server it uploads to. A tab
  showing the server's web UI was recorded like any other, its requests with
  the secret, and so was the application's secret page, which returns the
  secret in a response body. A tab showing the server's origin is now not
  attached, a recorded tab that goes there is let go until it loads a page
  elsewhere, and a request to the server's origin, or made by a frame of the
  server in another page, is left out. The extension's own uploads were not
  recorded, and are not: the service worker that sends them is never
  attached.

## [1.0.0] - 2026-09-17

Initial public release.

### Added

- Chrome extension that records all tabs, iframes, workers and WebSocket frames
  through the DevTools protocol, with wire-level headers and response bodies.
- Incremental, compressed upload with local persistence until the server
  acknowledges each chunk.
- Projects: captures are grouped by a project selected or created in the
  extension.
- Server with filesystem and Vercel Blob storage, deployable on Vercel, in
  Docker or as a Node.js process.
- Web UI for browsing captures by project, inspecting requests, and downloading
  or deleting captures.
- HTTP API with per-request index, single-entry and search views, and cursor
  paging.
- CLI: `projects`, `list`, `index`, `entry`, `search`, `get`, `import`, `rm`,
  `status`, `verify`.
- Protocol specification, conformance suite and a single-file reference server.

[Unreleased]: https://github.com/davidhill-hash/netcapture/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/davidhill-hash/netcapture/compare/v1.0.0...v1.3.0
[1.0.0]: https://github.com/davidhill-hash/netcapture/releases/tag/v1.0.0
