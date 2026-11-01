# Protocol

This document specifies version 1 of the netcapture protocol: the HTTP API
between a netcapture server and its clients (the browser extension, the CLI and
the web UI).

The conformance suite in [`cli/verify.mjs`](../cli/verify.mjs) tests every
requirement in this document. Where the two differ, the suite is authoritative.

- [Overview](#overview)
- [Conventions](#conventions)
- [Authentication](#authentication)
- [Errors](#errors)
- [Versioning](#versioning)
- [Features](#features)
- [`GET /api/ingest`: capabilities](#get-apiingest-capabilities)
- [`POST /api/ingest`: upload](#post-apiingest-upload)
- [`GET /api/captures`: list captures](#get-apicaptures-list-captures)
- [`GET /api/captures?view=projects`: list projects](#get-apicapturesviewprojects-list-projects)
- [`DELETE /api/captures`: delete a capture](#delete-apicaptures-delete-a-capture)
- [`GET /api/captures?view=blobs`: report blobs](#get-apicapturesviewblobs-report-blobs)
- [`DELETE /api/captures?view=blobs`: sweep blobs](#delete-apicapturesviewblobs-sweep-blobs)
- [`GET /api/captures/{id}`: read a capture](#get-apicapturesid-read-a-capture)
- [Web UI (optional)](#web-ui-optional)
- [Storage layout](#storage-layout)

## Overview

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/ingest` | Report server capabilities. Unauthenticated. |
| `POST` | `/api/ingest` | Upload: `start`, `chunk`, `finish`, and with the `blobs` feature `have` and `blob`. |
| `GET` | `/api/captures` | List captures, or projects with `view=projects`. |
| `DELETE` | `/api/captures` | Delete one capture. |
| `GET` | `/api/captures/{id}` | Download a capture, or read its `index`, one `entry`, its `chunks` or one `chunk`, its `events` or one `event`, or `search` it; with the `blobs` feature, read a `blob` of its project. |

A **capture** is one recording session, identified by a capture id and belonging
to one **project**. A capture is uploaded incrementally: one `start`, a sequence
of numbered `chunk`s, and one `finish`. It can be read at any point during the
upload.

Three properties are required of every server:

1. **Chunks are written by replacement.** A chunk is addressed by
   `(project, captureId, seq)`. Writing a chunk replaces any chunk stored at
   that address. Clients resend a chunk with the same `seq` when an
   acknowledgement is lost; appending would duplicate its entries.
2. **Reads reflect completed writes immediately.** Captures are read while
   recording.
3. **Projects are isolated.** A capture id resolves only within the project it
   was uploaded to. The same id may exist in several projects.

## Conventions

### Names

`captureId` and `project` must match:

```
^[A-Za-z0-9._-]{1,120}$
```

and must not consist only of dots. As one expression:

```
^(?!\.+$)[A-Za-z0-9._-]{1,120}$
```

A value that is not a valid name is rejected with `400`, wherever it appears:
in an upload, a read, a delete, or a listing's `project` or `before`. Servers
must not sanitise or rewrite names. Because names are used as storage path
segments, this rule is also the defence against path traversal.

An absent or empty `project` means `default`, for both reads and writes. An
absent `captureId` is an error.

#### v1 clarification: names made only of dots

The first pattern admits `.`, `..`, `...` and every longer run of dots. None of
them is a valid name, and a server must reject each with `400`. This is a
clarification of version 1, not a change to it (see [Versioning](#versioning)):
no client needs such a name, and none could be served safely. `.` and `..` are
path segments that a filesystem resolves and that a URL normalises, so a server
that used them as storage path segments read, wrote and deleted outside the
capture named. On the reference server and on the application with filesystem
storage, both of version 1.0.0, `DELETE /api/captures?project=..&id=captures`
removed every project's captures.

Rejecting these names is required. A server should also check, at the point
where a name becomes a storage path or key, that the result lies inside that
capture's own location, so that its storage does not depend on every route
having checked the name first.

### Ordering

Capture ids begin with a UTC timestamp, so ordering by id is chronological.
Wherever this document orders ids, it means ordinal (byte-wise) string
comparison. Locale-aware collation must not be used, because clients page
through listings with the `before` cursor and depend on a consistent order.

### Headers

Every response from an `/api/` endpoint, including errors and file downloads,
carries:

| Header | Value |
|---|---|
| `x-netcapture-protocol` | `1` |
| `Cache-Control` | `no-store` |

JSON responses use `Content-Type: application/json`. Clients send
`x-netcapture-protocol: 1` on uploads; servers are not required to check it.

A server should also send `X-Content-Type-Options: nosniff` on these
responses, as both servers in this repository do. A body can hold what a
recorded page wrote, its HTML included, and a browser must read it only as
the type the response says it is. Clients do not depend on the header.

Cross-origin access (CORS) is outside the scope of the protocol. None of the
standard clients require it.

### JSON

The members of a JSON object have no order. Clients must not depend on one:
a streamed view writes its totals, such as `count`, after its rows, because
they are known only once every row has been written.

## Authentication

All endpoints except `GET /api/ingest` require the shared secret in a request
header:

```
x-netcapture-secret: <secret>
```

A missing or incorrect secret is `401`.

Requirements:

- The secret is accepted only in the header. Servers must not accept it in the
  query string, because URLs are recorded in access logs and browser history.

- When no secret is configured, the server must reject every authenticated
  request. It must never fall back to open access.
- The comparison must not leak the secret's length or content through timing.
  Compare fixed-length digests in constant time:

```js
const a = createHash('sha256').update(String(supplied), 'utf8').digest();
const b = createHash('sha256').update(expected, 'utf8').digest();
return timingSafeEqual(a, b);
```

## Errors

Every response with a status other than `2xx` has a JSON body:

```json
{ "error": "human-readable description" }
```

Some errors carry an additional field: `413` includes `maxChunkBytes`, an
out-of-range `view=entry` or `view=event` includes `count`, and a `503` sent
because the storage asks to be retried later, and a `409` of a
[sweep](#delete-apicapturesviewblobs-sweep-blobs), include `retryAfter`.

| Status | Meaning |
|---|---|
| `400` | Malformed name, `seq`, `n`, `op`, cursor (`before`, `after`, `cursor`) or body; a required parameter is missing; a blob refused by its checks (see [`op: "blob"`](#op-blob)) |
| `401` | Missing or incorrect secret |
| `404` | No such capture in that project; `finish` for an unknown capture; `n` out of range, of an entry or an event; no chunk at that `seq` |
| `405` | Method not supported by the route |
| `409` | A [sweep](#delete-apicapturesviewblobs-sweep-blobs) found its project written since it began, and removed nothing in that request. The response carries `Retry-After`, in seconds, and the same number as `retryAfter` in its body. |
| `413` | Chunk, or any other request body, larger than `maxChunkBytes` after decompression |
| `503` | The storage asks to be retried later, as Vercel Blob does when it rate-limits a store, or a removal of a [sweep](#delete-apicapturesviewblobs-sweep-blobs) waits for what was under way when it began. The response may carry `Retry-After`, in seconds, and the same number as `retryAfter` in its body; a client waits at least that long before it retries. |
| `5xx` | Storage or server failure. Clients retry later. |

## Versioning

The protocol version changes only for a change that an existing client cannot
tolerate, such as renaming an operation or changing how chunks are addressed.
Adding fields, views or operations does not change the version. Clients and
servers must ignore fields they do not recognise.

That last rule is how version 1 grows: a client sends a field added later to
servers written before it, and a server that refused the request would break
that client. The conformance suite checks it for `start` and `chunk` under the
heading `unrecognised fields`. Its earlier versions did not, so a server that
passed them can fail these checks; the requirement itself is not new.

A **clarification** makes a requirement explicit that this document left
implicit, after servers were found not to meet it. It does not change the
version either: it concerns only requests that no conforming client sends. The
conformance suite checks clarifications under the heading `v1 clarifications`.

### Compatibility

Clients and servers of every release that implements version 1 work
together. What each combination does with what was added after release 1.0:

| Client | Server | Behaviour |
|---|---|---|
| Extension or CLI of 1.0 | Later | Unchanged. They ignore `features`, the views they do not use, `policy` and `events` in metadata, the `events` and `refs` counts in a chunk's reply, the fields index rows gain with `events` and `blobs`, and a download's `log._events`. The index and search write their totals after their rows, which a JSON parser does not notice. A body a later client stored in a blob they read whole, in the download and `view=entry`, where a server with the `blobs` feature puts it back as its `text`, beside a `_blob` they ignore; `import` of such a download uploads it inline. Their `view=search` sends no `blobs=on`, so it does not search a body stored in a blob, and finds fewer hits in such a capture than in one with its bodies inline. |
| Later extension or CLI | 1.0, or another server without `features` | No `policy` and no events are sent: the extension keeps the events it records in the browser, for **Save .har**. Captures are uploaded and read as with 1.0. |
| Later extension or CLI | A server that lists `policy` | A capture's policy, when the client has one, is sent with its `start`, and kept. |
| Later extension or CLI | A server that lists `events` | Events a client records are sent with its chunks, and read back with `view=events`, `view=event` and the download's `log._events`. A client that finds no events count in a chunk's reply, as when the server's operator has since turned the feature off, sends no more events for that capture; the extension keeps them in the browser. |
| Extension of 1.1 or 1.2 | A server that lists [`blobs`](#blobs) | It uploads no blobs: it uploads as to a server without the feature, and ignores the `refs` count in a chunk's reply. It notes in the policy it pins at Start that the server offered blobs. |
| Extension of 1.3 or later | A server that lists [`blobs`](#blobs) | A capture that keeps every body with no limit, whose server listed the feature at Start, keeps each body of 64 KiB or more as a blob, once per project (any other capture keeps its bodies inline, as to a server without the feature): `have` asks which of a chunk's blobs the project lacks, the extension uploads those, at most 2 at a time, and sends the chunk with references once the server has them all. A body the server refuses as a blob (`400`, or `413` as too large) is left out of its entry, `blob-rejected` or `too-large-for-server`. A chunk reply whose `refs` does not count the chunk's references, or a `have` the server does not know, has the capture's bodies sent inline from then on, that chunk's again under its `seq`; a server that does not list the feature gets them inline throughout, as before ([docs/extension.md](extension.md#bodies-stored-once)). |
| Later CLI | A server that lists [`blobs`](#blobs) | `import` uploads each body of 64 KB or more as a blob, once per project, after `have`, and refers to it from its entry; a body the server refuses as a blob, or whose `blob` would not fit `maxChunkBytes` less 64 KB, goes inline. A chunk reply whose `refs` does not count the chunk's references has its chunk sent again with every body inline, and the rest of the import too. The CLI reads the blobs captures refer to (below), and `gc` reports and sweeps a project's blobs. |
| Later extension | Any, while `GET /api/ingest` goes unanswered (a network error, a timeout, a `5xx` or a `429`) | Nothing of a capture is sent, its `start` included: it is held in the browser, and the question asked again before each upload. An answer without capabilities, such as a `404`, counts as an answer that offers nothing. |
| Any client | A server that does not list a view | The client finds that out from `views`, and does not request the view: such a server would answer with the HAR download. |
| Later CLI | Any | The reports (`endpoints`, `channels`, `export --format openapi`) and `export --format wacz` ([docs/export.md](export.md)) read a capture through `view=chunks` and `view=chunk` when the server lists them, and otherwise through the HAR download. A body a chunk view gives as a [reference](#references) is read from its blob with `view=blob`, on a server that lists it, and checked against its digest: by the reports when it is one they read, an API call's or a document's, by the WACZ export every one, whatever its type, at most 4 requests at a time. On a server that does not list `view=blob`, a reference is a body not seen, as its download gives it. |
| Conformance suite of 1.0 | Later | Passes. |
| Later conformance suite | A server that passed the suite of 1.0 | Passes, except for checks the 1.0 suite did not make, each group under its own heading. A failure under `v1 clarifications` is a security bug to fix. A failure under `unrecognised fields` breaks clients that send fields added to version 1 later. Sections for features and views the server does not list are skipped. |

The repository tests these combinations against release 1.0.0
(`npm run test:compat`, and the compatibility runs of the browser tests).

## Features

A **feature** is an optional bundle of behaviour that this document defines.
A server implements a feature whole or not at all, and lists the features it
offers in the capabilities' `features`. A client uses a feature only when the
server lists it.

- `features` is a list of strings. When it is absent, as from servers of 1.0,
  the server offers no features.
- Names without a dot are reserved for this document. Another implementation
  names a feature of its own `vendor.name`, such as `acme.audit`.
- Features are independent: none requires another.
- A server that implements a feature but does not list it, for example
  because its operator turned it off, behaves as a server without it.
- The conformance suite checks each feature in a section of its own, run only
  when the server lists the feature, or when `--assume` names it. Its
  `blobs` section uploads two blobs a server must keep, in its own project,
  at the same addresses on every run: the empty one, and one of 70 bytes of
  text that names the suite, which it reads back. It does not sweep that
  project, where another run's blob could be between its upload and the
  chunk that refers to it: it checks the report and the sweep in a project
  of the run's own, which it leaves with no blob. Every other blob it sends
  is one a server must refuse.

| Feature | What it adds |
|---|---|
| `policy` | A `start` carries the capture's recording settings, which the server keeps with its metadata |
| `events` | A `chunk` carries page activity as events, which the server keeps by `seq` and serves as `view=events`, `view=event` and the download's `log._events`; index rows carry the fields that join an entry to the events |
| `blobs` | Large content is stored once per project, by its SHA-256: a client asks which blobs a project lacks (`have`) and uploads each once (`blob`), which the server checks before it stores it; chunks refer to blobs, and a chunk's reply counts the blobs it refers to (`refs`); the HAR download and `view=entry` put a body's content back, `view=blob` serves a blob, and `view=search&blobs=on` searches text blobs; `view=blobs` walks a project's blobs and references a page at a time, and a sweep removes those no capture refers to |

### `policy`

The recording settings a client pinned when it started the capture, kept with
the capture so that a reader can tell what was recorded, and what was not.

- A `start` may carry `policy`, a JSON object. The server stores it in the
  capture's metadata as `policy`, as it was sent. It is therefore returned
  wherever the metadata is: in the `start` and `finish` replies, in list rows,
  as part of `capture` in `view=index`, and in the HAR download's
  `log._capture`.
- `finish` keeps it. A later `start` replaces the metadata, and the policy
  with it: one without a `policy` leaves the capture without one.
- A `policy` that is not an object (an array, a string, a number, `true`,
  `null`), or whose compact JSON, with no whitespace between tokens, is longer
  than 4,096 bytes in UTF-8, is dropped: the `start` succeeds, and the
  metadata has no `policy`. A server never refuses a `start` because of its
  policy.
- The policy is opaque to the server, which neither reads nor checks its
  members. The client that sends it defines them.
- Clients send `policy` only to a server that lists the feature. A server
  without it ignores the field, as it does any field it does not recognise.

### `events`

Page activity recorded with a capture, such as what was clicked and typed,
navigations, tabs and dialogs. A client sends it as **events** with the
chunks it records them in, and a reader reads them back with
[`view=events`](#viewevents), [`view=event`](#viewevent) and the
[HAR download](#har-download)'s `log._events`. The server keeps events and
returns them; it never reads, checks or interprets one.

#### Event envelope

An event is a JSON object. These members are defined for every event; the
kinds of event, and the members each kind adds, are defined by the clients
that record them, not by this document.

| Member | Required | Description |
|---|---|---|
| `id` | yes | At most 64 characters, unique within the capture |
| `kind` | yes | At most 40 characters. Kinds without a dot are reserved for netcapture; another recorder names a kind of its own `vendor.kind`, such as `acme.audit`. |
| `t` | yes | When it happened, in milliseconds since the epoch, possibly fractional, on the clock of the entries' `startedDateTime` |
| `tab` | no | The browser tab, as the entries' `_tabId` |
| `frame` | no | The frame, as the entries' `_frameId`. Absent when unknown. |
| `top` | no | `true` for an event in the tab's top-level frame |
| `url` | no | The document's URL, at most 2,048 characters |
| `page` | no | The HAR page current in the tab, as the entries' `pageref` |
| `detail` | no | Everything large about the event. [Rows](#viewevents) leave it out. |

Clients:

- keep an event to at most 16,384 bytes of JSON in UTF-8, or 262,144 bytes
  for one of kind `outline` or `snapshot`, and its members other than
  `detail` to at most 2,048 bytes together;
- leave out members that are `null` or `false`;
- send events only to a server that lists the feature;
- when a chunk carried events and its reply has no numeric `events` equal to
  the number sent, keep those events themselves, send no more events for
  that capture, and record that they were not stored. This guards against a
  server whose operator turned the feature off, or that was rolled back to a
  version without it, since the capture started.

Servers do not check these limits.

#### What a server with the feature does

1. **Stores a chunk's `events`** at `(project, captureId, seq)`, as received,
   alongside its entries: a non-empty array replaces whatever events that
   `seq` had. An absent `events`, an empty array, or a value that is not an
   array means that the `seq` has no events, and removes any it had: a chunk
   sent again replaces its events as it replaces its entries.
2. **Counts them in the reply:** every chunk reply has `events`, the number
   of events stored for that `seq`, `0` when there are none.
3. **Never refuses an event:** not for its kind or its members, and not for
   being something other than an object, which is stored as received too.
   A chunk with events and no entries is accepted, and has no entries.
4. **Serves [`view=events`](#viewevents) and [`view=event`](#viewevent),**
   and lists both in the capabilities' `views`.
5. **Adds the join fields to [index rows](#index-rows)** whenever the entry
   has them: `page`, `frame`, `req`, `initiator`, `op` and `target`. Events
   name a page, a frame and a request by these, so without them a reader
   could not tell which requests an event belongs with. What a reader makes
   of the joins is its own: a `link` event is a fact its client recorded,
   that a request carried a value entered on the page, while the action a
   reader lists a request under, as `netcapture timeline` does, is read when
   the capture is read, and says only that the request started after it
   ([docs/events.md](events.md#joining-events-to-requests)).
6. **Appends `log._events` to the [HAR download](#har-download).**
7. **Keeps a `finish`'s `events`,** the number of events the client
   recorded for the capture, in the metadata. It counts those that did not
   reach the server too, so a reader that finds fewer stored knows that
   some are missing.
8. **Gives each `seq`'s events in the [chunk views](#viewchunks-and-viewchunk)**,
   when it offers them.

A server without the feature, or whose operator turned it off, ignores
`events` in a chunk and in a finish, as it ignores any field it does not
recognise, does not list `events` and `event` in `views`, and answers those
views, as any view it does not support, with the HAR download.

### `blobs`

Content stored once per project, under the SHA-256 of its bytes: large
response and request bodies, and the other large values a client records.
A client asks which of a list of blobs a project lacks with
[`have`](#op-have), uploads each one it lacks once with [`blob`](#op-blob),
and refers to it from the chunks it sends, by its digest, in place of the
content. A server with the feature checks each blob against its digest
before it stores it, and counts in every chunk's reply the blobs that chunk
refers to.

A blob stays stored when no capture refers to it any more, as when the
captures that did are deleted, until a
[sweep](#delete-apicapturesviewblobs-sweep-blobs) of its project, which a
client asks for, removes it; [`view=blobs`](#get-apicapturesviewblobs-report-blobs)
gives a client, a page at a time, what it takes to say how many blobs a
project has and how many a sweep would remove. A
server never sweeps on its own, and deleting a capture never starts one.
The servers in this repository list the feature only when their operator
names it in `NETCAPTURE_FEATURES` ([docs/self-hosting.md](self-hosting.md#blobs-on-vercel)).

- **Digest.** `sha256:` followed by the 64 lowercase hex digits of the
  SHA-256 of the blob's bytes, as in
  `sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`,
  the digest of no bytes. Nothing else is a digest. A blob is bytes, with no
  type: what refers to it says what they are.
- **Per project.** A blob belongs to a project, not to a capture, and is
  stored once however many captures of the project refer to it. A capture
  refers only to blobs of its own project, and `have` answers for the
  project of the request alone, so that whether some content exists in
  another project cannot be asked. Content uploaded to two projects is
  stored twice.
- **Checked before it is stored.** A server stores bytes at a digest only
  once it has checked that they have that digest. A blob is uploaded once
  and kept, so a wrong one would stay: every later `have` would report it
  present, and every capture that referred to it would read the wrong
  bytes. A blob that fails the check is refused, and nothing is stored.

#### References

A **reference** is an object that meets all three conditions:

1. it has a member `_blob` whose value is an object with a string `digest`,
   a digest as above, and a `bytes`, an integer of 0 or more, the blob's
   length;
2. it has no member `text`, not even `""` or `null`;
3. it is in one of these places, and in no other:
   - an entry's `response.content`;
   - an entry's `request.postData`;
   - any object under an event's `detail`, `detail` itself included, on a
     server with the [`events`](#events) feature.

```json
"content": { "size": 1931774, "mimeType": "application/javascript",
             "_blob": { "digest": "sha256:<64 lowercase hex>", "bytes": 1931774 } }
```

A body's blob is the UTF-8 encoding of the text it stands for, or, when the
object has `"encoding": "base64"`, or `"_encoding": "base64"` as a
request's `postData` says it is binary, the decoded bytes. A `_blob` anywhere
else, such as in pages or on an entry itself, is not a reference, and
neither is a malformed one or one next to a `text`: each is stored as sent,
as any member is. A reference to a blob the project does not have is
accepted and stored all the same.

#### What a server with the feature does

1. **Answers [`have`](#op-have)** for the project of the request.
2. **Stores a [`blob`](#op-blob)** at its digest in the project, once it has
   checked its length and its digest, and refuses it otherwise.
3. **Counts references in every chunk's reply:** `refs`, the number of
   distinct digests the chunk's references name, `0` when there are none. A
   client that sent references and finds no count in the reply learns that
   the server did not take them for references, as one whose operator has
   since turned the feature off.
4. **Keeps the references of each `seq`,** so that it knows which blobs its
   captures still refer to, and removes them with its capture. Whichever
   chunk and events it stores for a `seq`, and whatever uploads of the
   `seq` overlapped or failed before, the blobs they refer to are among
   those it keeps for the `seq`; it may keep more. [Storage
   layout](#storage-layout) shows how the servers in this repository keep
   them.
5. **Returns references as stored** in the [chunk views](#viewchunks-and-viewchunk).
6. **Puts entries' bodies back** in the HAR download and `view=entry`, and
   serves blobs with [`view=blob`](#viewblob) (see [Reads](#reads)).
7. **Searches text blobs** with [`view=search&blobs=on`](#viewsearch).
8. **Says which index rows have a body in a blob** ([Index rows](#index-rows)).
9. **Reports a project's blobs,** a bounded page at a time, with
   [`view=blobs`](#get-apicapturesviewblobs-report-blobs),
   and **removes those no capture refers to** when a client asks for a
   [sweep](#delete-apicapturesviewblobs-sweep-blobs), never otherwise, and
   never while the project is being written.

A server without the feature, or whose operator turned it off, answers
`have` and `blob` as operations it does not know, with `400`, and has no
`refs` in its chunks' replies: a `_blob` is then a member like any other,
which every read gives as it was stored, and `view=blob` and `view=blobs`
are views it does not know.

#### Reads

The reads that predate the feature give a body whole, so that a client
written before it, which reads `text`, reads every body:

- **The HAR download and `view=entry` put entries' bodies back.** A
  reference in an entry's `response.content` or `request.postData` gains a
  `text`: the blob's bytes decoded as UTF-8, a byte order mark kept and
  bytes that are not UTF-8 read as U+FFFD, or, when the object says it is
  base64 (above), the bytes in base64. The reference keeps its `_blob`, so
  that the object is no longer a reference: a client that uploads it again
  uploads the body inline. A reference to a blob the project lacks gains
  `"_blobMissing": true` instead, and no `text`.
- **`view=entry&blobs=refs` and the [chunk views](#viewchunks-and-viewchunk)
  give entries as stored**, so that a reader that reads what it needs of a
  body itself, with [`view=blob`](#viewblob), never pulls a body of
  megabytes it would not show.
- **References under an event's `detail` are never put back**, in the
  download's `log._events` or in `view=event`: a client of 1.0 does not read
  events, and inlining a capture's snapshots and screenshots would add tens
  of megabytes an hour to every download. A reader of events reads them with
  [`view=blob`](#viewblob).

A blob is put back as it is read, never held whole, so that a download stays
streamed (see [Streaming](#streaming)): only a chunk that names a `_blob`
somewhere in its text needs to be read as JSON, and any other is spliced into
the download as it is stored. A blob that cannot be read breaks the response
off, as a chunk that cannot be read does.

## `GET /api/ingest`: capabilities

Unauthenticated. Returns no information about stored data. Clients call it
before uploading to learn the chunk size limit, and to distinguish an incorrect
secret from an address that is not a netcapture server.

```json
{
  "protocol": 1,
  "server": "netcapture",
  "storage": "filesystem (/data)",
  "maxChunkBytes": 20000000,
  "encodings": ["gzip", "identity"],
  "views": ["index", "entry", "search", "projects", "chunks", "chunk", "events", "event"],
  "features": ["policy", "events"],
  "ui": "/captures"
}
```

| Field | Description |
|---|---|
| `protocol` | `1` |
| `server`, `storage` | Free-form descriptions for display |
| `maxChunkBytes` | Largest accepted chunk body in bytes, measured **after decompression** |
| `encodings` | Accepted request body encodings. `gzip` and `identity` are required. |
| `views` | Supported views: `index`, `entry` and `search` of a capture, which every server supports; `chunks` and `chunk` of a capture and `projects` of the listing, which are optional; `events` and `event` of a capture, which a server lists with the [`events`](#events) feature; and `blob` of a capture and `blobs` of the listing, which it lists with the [`blobs`](#blobs) feature. A client checks this list before it uses an optional view. |
| `features` | Optional. The [features](#features) the server offers. Absent means none. |
| `ui` | Optional. Path of the [web UI](#web-ui-optional). Omitted when there is none. |
| `viewOrigin` | Optional. An origin, `scheme://host[:port]` with `http` or `https` and nothing after it, on which the server shows what captures recorded, other than its own: the application's snapshot viewer when `NETCAPTURE_VIEW_ORIGIN` sets one. A client records nothing there, as it records nothing on the server's own origin. A client ignores any other value, and a client of 1.0, which does not know the field, ignores it too. Omitted when there is none, as both servers in this repository omit it by default. |

`maxChunkBytes` must not exceed what the hosting platform or reverse proxy in
front of the server accepts. A platform that rejects large bodies does so
before the server runs, with its own error format.

## `POST /api/ingest`: upload

The body is a JSON object whose `op` field selects the operation. If the request
carries `x-netcapture-encoding: gzip`, the body is gzip-compressed; otherwise it
is plain JSON. Servers must accept both and must ignore `Content-Type`.

**Size limit.** The server counts bytes after decompression and rejects a body
larger than `maxChunkBytes`:

```
413 { "error": "...", "maxChunkBytes": 20000000 }
```

The limit applies to the decompressed size because that is what clients
measure, and because it bounds the cost of a malicious compressed body. Clients
respond to `413` by sending smaller chunks. It applies to every operation, a
[`blob`](#op-blob) included.

A body that is not valid JSON, or an unknown `op`, is `400`.

### `op: "start"`

```json
{
  "op": "start",
  "captureId": "20260909-164200-checkout",
  "project": "acme-shop",
  "label": "checkout returns 500",
  "startedAt": "2026-09-09T16:42:00.000Z",
  "userAgent": "Mozilla/5.0 ...",
  "scope": "all-tabs",
  "bodies": "text",
  "redacted": false
}
```

Only `captureId` is required. The server stores the fields listed here as the
capture's metadata, with `captureId` stored as `id` and `status` set to
`"recording"`, and ignores any other. A server with the
[`policy`](#policy) feature also stores `policy`.

```
200 { "ok": true, "capture": { ...metadata... } }
```

A `start` for an existing capture replaces its metadata (so `status` returns to
`"recording"` and `endedAt` is removed) and leaves its chunks unchanged. Clients
resend `start` when the first response was lost.

### `op: "chunk"`

```json
{
  "op": "chunk",
  "captureId": "20260909-164200-checkout",
  "project": "acme-shop",
  "seq": 1,
  "entries": [ { "...": "HAR 1.2 entry" } ],
  "pages": [ { "...": "HAR 1.2 page" } ]
}
```

- `seq` is an integer ≥ 1. Any other value is `400`.
- `entries` is stored at `(project, captureId, seq)`, replacing any existing
  chunk at that address.
- `pages` is optional. When non-empty it is stored at the same address. The
  same page id can appear in several chunks; the last version is used.
- `events` is optional, and only for a server with the [`events`](#events)
  feature, which stores them at the same address. A server without it
  ignores the field.
- A chunk is accepted even if no `start` was received for the capture.

```
200 { "ok": true, "seq": 1, "entries": 37 }
```

A server with the `events` feature adds the number of events it stored for
the `seq`, `0` when there are none:

```
200 { "ok": true, "seq": 1, "entries": 37, "events": 4 }
```

A server with the [`blobs`](#blobs) feature adds `refs`, the number of
distinct blobs the chunk's [references](#references) name, `0` when there
are none. A chunk is stored with its references as sent, whether or not the
project has the blobs they name:

```
200 { "ok": true, "seq": 1, "entries": 37, "events": 4, "refs": 3 }
```

### `op: "finish"`

```json
{
  "op": "finish",
  "captureId": "20260909-164200-checkout",
  "project": "acme-shop",
  "endedAt": "2026-09-09T16:51:12.000Z",
  "entries": 1204,
  "chunks": 9
}
```

Merges `endedAt`, `entries` and `chunks` into the metadata and sets `status` to
`"finished"`. If the capture has no metadata, the response is `404`.

A server with the [`events`](#events) feature also merges `events`, the
number of events the client recorded for the capture, when it is an integer
of 0 or more. Any other value, or none, leaves the stored count as it was,
and is never a reason to refuse the `finish`.

```
200 { "ok": true, "capture": { ...metadata... } }
```

`finish` is not guaranteed to arrive. A capture whose status remains
`"recording"` must be fully readable.

### `op: "have"`

With the [`blobs`](#blobs) feature: which of a list of blobs the project
lacks.

```json
{
  "op": "have",
  "captureId": "20260909-164200-checkout",
  "project": "acme-shop",
  "digests": ["sha256:<64 lowercase hex>", "sha256:<64 lowercase hex>"]
}
```

- `digests` is a list of at most 100 digests. A longer list, a list with
  anything in it that is not a digest, or a `digests` that is not a list, is
  `400`. An empty list asks about none.
- `captureId` is required and must be a valid name, as for every
  operation, but the capture need not exist: a client uploads the blobs a
  chunk refers to before the chunk.
- The answer is for `project` alone.

```
200 { "ok": true, "missing": ["sha256:<64 lowercase hex>"] }
```

`missing` lists the digests of the request for which the project has no
blob. A client reads it as a set: its order, and whether a digest the
request gives twice is listed twice, are the server's. The servers in this
repository list each once, in the order in which the request first gives
it.

### `op: "blob"`

With the [`blobs`](#blobs) feature: uploads one blob to the project.

```json
{
  "op": "blob",
  "captureId": "20260909-164200-checkout",
  "project": "acme-shop",
  "digest": "sha256:<64 lowercase hex>",
  "bytes": 1931774,
  "text": "..."
}
```

- The blob's bytes are sent either as `text`, whose UTF-8 encoding they
  are, or as `data`, in base64 as RFC 4648 section 4 writes it, padded.
  Exactly one of the two members is present: both, or neither, is `400`,
  whatever their values.
- `bytes` is the blob's length, an integer of 0 or more.
- The server decodes the payload and checks its length and its digest
  before it stores anything. A payload of another length or another digest
  is `400`, and nothing is stored. So is a malformed `digest` or `bytes`, a
  `text` that is not a string, and a `data` that is not base64.
- A client does not send a `text` that is not well-formed Unicode, such as
  one with a lone surrogate, which has no UTF-8 encoding: it keeps such
  content inline. A server may refuse one with `400`, as the servers in this
  repository do, or check the digest against the bytes it has once its JSON
  parser has replaced each lone surrogate with U+FFFD, as many parsers do.
- The blob is stored at its digest, in the project. Uploading a blob that
  the project has already is `200` too.
- `captureId` is required and must be a valid name, as for `have`; the
  capture need not exist.
- A request over `maxChunkBytes` is `413`, as any other. There is no
  separate limit for blobs.

```
200 { "ok": true, "digest": "sha256:<64 lowercase hex>", "bytes": 1931774 }
```

A server whose storage limits the rate of its requests, such as Vercel
Blob, can answer `have` and `blob`, and any other operation, with `503` and
`Retry-After` (see [Errors](#errors)). The application does so for every
operation while it offers blobs, and answers a rate-limited write with
`502`, as any other failure, without them.

## `GET /api/captures`: list captures

| Parameter | Description |
|---|---|
| `project` | Restrict to one project. Without it, captures from all projects are listed. |
| `limit` | Maximum rows. Default 50, maximum 200. |
| `before` | Return only captures whose id orders strictly before this id. |

```json
{
  "captures": [
    {
      "id": "20260909-164200-checkout",
      "project": "acme-shop",
      "label": "checkout returns 500",
      "startedAt": "2026-09-09T16:42:00.000Z",
      "endedAt": "2026-09-09T16:51:12.000Z",
      "status": "finished",
      "entries": 1204,
      "chunks": 9,
      "bytes": 11534336,
      "har": "/api/captures/20260909-164200-checkout?project=acme-shop",
      "index": "/api/captures/20260909-164200-checkout?project=acme-shop&view=index"
    }
  ]
}
```

Each row is the capture's metadata plus:

| Field | Description |
|---|---|
| `bytes` | Total stored size of the capture |
| `har`, `index` | Paths, relative to the server address, for downloading the capture and reading its index |

Rows are ordered by id, newest first, regardless of project.

`before` is a cursor. To page, pass the last id of one page as `before` for the
next; a page shorter than `limit` is the last. Within a project, ids are unique
and paging is exact. Across projects, two captures can share an id, and a
cursor on that id skips the other. A `before` or `project` value that is not a
valid name is `400`.

## `GET /api/captures?view=projects`: list projects

```json
{
  "projects": [
    { "project": "acme-shop", "captures": 12, "bytes": 88160256, "newest": "20260909-164200-checkout" }
  ]
}
```

Ordered by `newest`, newest first. The list is derived from stored captures:
a project exists while it has at least one capture, and the blobs of the
[`blobs`](#blobs) feature do not make one. There is no operation to create
or delete a project.

## `DELETE /api/captures`: delete a capture

`DELETE /api/captures?id={id}&project={project}` removes everything stored for
the capture.

```
200 { "ok": true, "removed": 6 }
```

`removed` is the number of stored objects deleted (at least the metadata plus
one per chunk). Deleting a capture that does not exist returns `200` with
`"removed": 0`. A missing `id` is `400`.

With the [`blobs`](#blobs) feature, the references the capture kept are
removed with it, and the blobs it referred to stay, for the other captures
of the project that may refer to them, until a
[sweep](#delete-apicapturesviewblobs-sweep-blobs) removes those that none
refers to.

## `GET /api/captures?view=blobs`: report blobs

With the [`blobs`](#blobs) feature. Removes nothing.

A project can hold more blobs and references than one request can read, so
this view is a walk: a client asks for one page at a time, and follows
`cursor` until a reply has none. Each page is a bounded amount of work for
the server, however much the project holds, and it is the client that joins
what the pages say.

`GET /api/captures?view=blobs&project={project}[&limit={n}][&cursor={cursor}][&sweep={sweep}]`
walks one project, its blobs first and then the references its captures keep:

```json
{
  "project": "blog",
  "blobs": [
    { "digest": "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "bytes": 1931774, "age": 172845 }
  ],
  "refs": [],
  "cursor": "eyJwcm9qZWN0IjoiYmxvZyIsIndhbGsiOiJibG9icyIsImF0IjpudWxsfQ"
}
```

| Field | Description |
|---|---|
| `blobs` | Blobs of the project: each one's `digest`, `bytes`, its stored size, which can be compressed ([Storage layout](#storage-layout)), and `age`, how long ago it was stored, in whole seconds |
| `refs` | Digests that references the project keeps name, the references of the `seq`s of its captures, whether or not the project has those blobs |
| `cursor` | Where the next page begins. Send it back as it is. The last page has none |

- A blob no page's `refs` names is one no capture refers to. Once every page
  has been read, a client can tell the blobs that are referred to from those
  that are not, how many and of what size, and with `age` how many a
  [sweep](#delete-apicapturesviewblobs-sweep-blobs) would remove. A client
  decides nothing from part of a walk: a page that failed leaves the walk
  unfinished, and it asks for that page again, with the same `cursor`, or
  stops.
- A page can hold blobs or references or neither, and still have a `cursor`.
  The servers in this repository give every blob before any reference, so
  that a reference stored while the blobs are listed is in the walk, but a
  client does not depend on the order, and a digest can come in `refs` more
  than once.
- `limit` asks for at most that many blobs, or stored lists of references, in
  a page. It is an integer of 1 or more, and asks for no more than the
  server gives anyway: anything else is `400`.
- A malformed `cursor`, or one a walk of another project gave, is `400`, and
  so is a `project` that is not a valid name.
- `sweep` names the [sweep](#delete-apicapturesviewblobs-sweep-blobs) the walk
  is for, whose mark the server then reads first: a page answers `409`, as a
  removal does, once it is gone. A malformed `sweep`, or one without a
  `project`, is `400`.
- A walk is no snapshot: what is stored while a client walks can be in it or
  not, and a blob can be gone by its last page. Only a
  [sweep](#delete-apicapturesviewblobs-sweep-blobs) needs to know, and it has
  its own check.

**What a page costs.** The servers in this repository list at most 1,000
blobs in a page, or make one listing of the project's capture objects and
read at most 200 stored lists of references from it, and at most 2 MB of
them, or one larger, and on a filesystem read at most 1,000 directories in
either. The time a page takes therefore does not depend on how many
references the project keeps; docs/self-hosting.md says what was measured.
A server keeps to bounds of its own, so that a page answers well within 20
seconds, as every request must, however much the project holds. A store that
limits how fast it can be read ends a page early, with what it read and a
`cursor` from there, so that a walk goes forward whatever the limit. One that
has read nothing is a `503` with `Retry-After`, as any request meets it, after
which a client asks for the same page again.

Without `project`, `GET /api/captures?view=blobs[&limit={n}][&cursor={cursor}]`
walks every project that has at least one blob, by name, a project whose
captures are all deleted included, which
[`view=projects`](#get-apicapturesviewprojects-list-projects) does not list:

```json
{ "projects": [{ "project": "blog", "blobs": 1000, "bytes": 260441625 }], "cursor": "eyJwcm9qZWN0IjpudWxsLCJ3YWxrIjoiYmxvYnMiLCJhdCI6bnVsbH0" }
```

Each row says what that page found of the project: a project with more blobs
than a page holds has a row in each, and a client adds them up.

## `DELETE /api/captures?view=blobs`: sweep blobs

With the [`blobs`](#blobs) feature.

A sweep removes the blobs of a project that no capture refers to. Which those
are takes a whole [walk](#get-apicapturesviewblobs-report-blobs) of the
project to find out, more than one request can do, so a client drives a sweep,
in three steps, each a bounded amount of work for the server:

1. **Begin.** `DELETE /api/captures?view=blobs&project={project}` stores a
   **mark** for the project, in place of any it had, and answers its id:

   ```
   200 { "ok": true, "sweep": "8c1f0d5e2b7a4c39a6e4f1d2c3b4a596" }
   ```

   The id is a string the client sends back as it is.

2. **Walk.** The client reads every page of `GET
   /api/captures?view=blobs&project={project}&sweep={sweep}`, from the first.
   The blobs it may name are those no page's `refs` names and that are as old
   as it wants them to be. With `sweep`, a page answers the `409` below as soon
   as the mark is gone, so that a client does not read the rest of a project
   for nothing, and a cursor belongs to that walk: one from any other is `400`.
   The last page says `walked`, a string the client sends back as it is. A
   page that has a `cursor` has none.
3. **Remove.** `DELETE /api/captures?view=blobs&project={project}&sweep={sweep}`
   with a JSON body removes the blobs it names, at most 1,000 in a request. A
   client with more sends more. Each request carries the `walked` of the walk.
   `last: true` on the final request, with an empty list when there is nothing
   to remove, takes the mark away:

   ```json
   { "digests": ["sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"], "walked": "5f3a9c0e1b7d", "last": true }
   ```

   ```
   200 { "ok": true, "removed": ["sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"] }
   ```

   `removed` lists digests of the request that the project no longer has. A
   server leaves out one the project never had when it can tell, but a store
   whose delete succeeds either way cannot, and lists it, so `removed` says
   what is gone, not that this request took it away; `have` says what a project
   has. A client that named what its walk found adds up what it removed from
   the `bytes` the walk gave. A removal that failed, as with a `503`, can be
   sent again as it was.

- `project` is required: a sweep without one, or with one that is not a
  valid name, is `400`. There is no default project. So is a removal with a
  malformed `sweep`, without a list of digests, with a digest that is
  malformed, or with more than 1,000, and one without the `walked` of this
  sweep's walk, which removes nothing, whatever it names.
- A sweep removes blobs of its project alone.
- **A project that is written while a sweep runs is not swept.** Every
  [`POST /api/ingest`](#post-apiingest-upload) operation that can add a
  reference, or lead a client to add one, removes the project's mark: a
  `chunk` with references, a `blob` and a `have`, when it begins, and the two
  that store something again once the references or the blob are stored,
  before the chunk is stored. A `start`, a `finish` and a `chunk` with no
  references add none, and need not: a server that removes the mark for those
  too is within the protocol. A removal reads the mark immediately before it
  removes anything. When the mark is gone, or is another sweep's, it removes
  nothing and answers
  `409 { "error": "project written during sweep", "retryAfter": 600 }` with
  `Retry-After`. A sweep of a project that is being recorded with bodies stored
  as blobs therefore usually stops at once.
- **Why that keeps every blob a chunk refers to.** A server writes a chunk's
  references before the chunk, and never changes them
  ([Storage layout](#storage-layout)). The walk comes after the mark, so a
  reference it did not see was written after the mark, and the operation that
  wrote it removed the mark, before it stored its chunk. A mark still there
  says there is no such reference. The check is one read, however large the
  project is; each removal makes it again, so a write while blobs are removed
  is seen by the next, and no sweep removes more than one batch of blobs
  past a write. Deleting a capture is no write: it only removes references,
  and a sweep goes on.
- **An operation already under way when a sweep begins.** Its first removal of
  the mark came before there was a mark, and what it stores can land behind the
  walk. Its second removal stops the sweep only if it comes before the sweep's
  last check, so a server removes nothing while an operation that began before
  the mark can still be running. A server of one process counts its operations,
  and answers a removal the `409` above while one of the project is under way.
  A server that cannot see them all, as functions on a serverless platform
  cannot one another, waits out the longest an operation can run: until then a
  removal removes nothing and answers `503` with `Retry-After`, the seconds
  left, and the same number as `retryAfter`. A client waits that long and sends
  it again, as for any `503`. A walk that took as long has nothing to wait for.
- A write that comes after the last check is not seen. A client that `have`
  told a blob was there, before the sweep began, and that sends a chunk
  referring to it after the removal, refers to a blob the project lacks,
  which reads give as `_blobMissing` ([Reads](#reads)), never as other
  bytes. The same goes for an operation that begins after the last check and
  lands before the blob is gone.
- **The client chooses, and the server removes what it is told.** No request
  of a server's can tell whether a blob is referred to, which takes every
  reference of the project: a server checks the mark, and that a whole walk
  of this sweep was made (`walked`), and that is all. So a client names a blob
  only from that walk, and stops at a page that failed. How old a blob must be is the client's to
  say too. A client that names a blob uploaded a moment ago can remove one
  that a recording has uploaded and not yet referred to, so it keeps a
  grace (`netcapture gc` keeps a day unless it is told otherwise). The grace
  counts from a blob's upload, not from when no capture referred to it any
  more: a blob uploaded longer ago can go as soon as the last capture that
  referred to it is deleted.
- A client that stops part-way leaves its mark behind, which does no harm:
  the next write removes it, and the next sweep replaces it. Blobs it
  removed by then stay removed. A mark never expires, and needs no cleaning
  up.
- A storage that caches reads can serve a removed blob for a short time
  after ([`view=blob`](#viewblob)). A client checks what a sweep removed
  with `have`, which does not read the cache, and which ends any sweep of the
  project.

A server without the feature does not know `view=blobs`: it answers this
request as a delete without an `id`, with `400`, and the report as the
listing of captures. A client checks `views` first.

## `GET /api/captures/{id}`: read a capture

All forms accept `project` (default `default`). An unknown capture is `404`.

| Query | Response |
|---|---|
| none | The capture as a HAR file |
| `view=index` | `{ "capture": {metadata}, "count": n, "entries": [row, ...] }` |
| `view=entry&n={n}` | `{ "capture": "{id}", "n": n, "entry": {HAR entry} }` |
| `view=search&q={text}` | `{ "capture": "{id}", "q", "in", "scanned", "hits", "entries": [row, ...] }`, and `blobsSearched` and `blobsSkipped` with `blobs=on` |
| `view=chunks` | `{ "capture": "{id}", "chunks": [{ "seq", "bytes", "pages", "events" }, ...] }` (optional) |
| `view=chunk&seq={seq}` | `{ "capture": "{id}", "seq": seq, "entries": [...], "pages": [...] }`, and `"events": [...]` with the `events` feature (optional) |
| `view=events` | `{ "capture": "{id}", "count": n, "events": [row, ...] }` (with the `events` feature) |
| `view=event&n={n}` | `{ "capture": "{id}", "n": n, "event": {event} }` (with the `events` feature) |
| `view=blob&digest={digest}` | A blob of the capture's project: its bytes (with the `blobs` feature) |

`capture` is the metadata object in `view=index` and the id string in the other
views.

A `view` that a server does not support is ignored, and the server returns the
HAR download, as servers of 1.0 do for every view added since. A client must
therefore find a view in the capabilities' `views` before it requests it.

### Streaming

A capture can hold tens of thousands of entries, and of events, so servers
should produce the HAR download, `view=index`, `view=search` and
`view=events` incrementally: write each row, entry or event into the
response as its chunk or its events are read, rather than build the whole
response in memory first. With the [`blobs`](#blobs) feature, a body a blob
holds can be as large as a request, so the download and `view=entry` should
write it as the blob is read too, and `view=blob` the blob itself. Hosting
platforms limit responses that are not streamed (Vercel refuses a buffered
response over 4.5 MB, which an index reaches at about 10,000 rows), and a
buffered response holds the whole result in the server's memory.

A server that fails after it has sent the status line must break off the
response, for example by closing the connection, rather than end it, so that
the client sees an error and not a response that only looks complete. A chunk
that cannot be read is such a failure. It must not be passed over as if it
were empty: the response would lack its entries, and every later `n` would
name another entry. The same holds of a `seq`'s events, and of a blob.

### Index rows

```json
{
  "n": 214, "at": "2026-09-09T16:43:10.113Z", "ms": 138,
  "method": "POST", "url": "https://shop.example.com/api/checkout", "status": 500,
  "type": "XHR", "mime": "application/json", "size": 4211,
  "hasBody": true, "posted": true, "tab": 7, "error": null
}
```

| Field | Source in the HAR entry |
|---|---|
| `n` | Zero-based position in the capture, counting across chunks in `seq` order |
| `at` | `startedDateTime` |
| `ms` | `time`, rounded |
| `method`, `url` | `request.method`, `request.url` |
| `status` | `response.status` |
| `type` | `_resourceType` |
| `mime` | `response.content.mimeType` |
| `size` | `response.content.size`, falling back to `response.bodySize` |
| `hasBody` | `response.content.text` is non-empty, or, with the [`blobs`](#blobs) feature, `response.content` is a reference |
| `posted` | `request.postData.text` is non-empty, or, with the `blobs` feature, `request.postData` is a reference |
| `tab`, `error` | `_tabId`, `_error` |

A server with the [`events`](#events) feature adds the fields that join an
entry to the events, each only when the entry has the field it comes from:

| Field | Source in the HAR entry |
|---|---|
| `page` | `pageref` |
| `frame` | `_frameId` |
| `req` | `_requestId` |
| `initiator` | `_initiator.type`, the type alone |
| `op` | `_operation` |
| `target` | `_target.type`, the type alone |

A server with the [`blobs`](#blobs) feature adds `"blob": true` to the row
of an entry whose `response.content` or `request.postData` is a
[reference](#references), and nothing to the others.

The rows of `view=search` are index rows too. Index rows must never include
request or response bodies.

### `view=entry`

`n` is required and must be an integer ≥ 0; otherwise `400`. An `n` beyond the
last entry is `404` with the body `{ "error": "...", "count": <entries> }`.

With the [`blobs`](#blobs) feature, the entry's bodies that blobs hold are
put back ([Reads](#reads)), unless `blobs=refs` is given, which returns the
entry as stored.

### `view=search`

Case-insensitive substring match.

| Parameter | Description |
|---|---|
| `q` | Required. Missing `q` is `400`. |
| `in` | `url` (request URL), `body` (POST data and response body) or `all` (default) |
| `limit` | Maximum rows. Default 50, maximum 500. |
| `blobs` | `on` searches the text bodies blobs hold too, with the [`blobs`](#blobs) feature |

`entries` and `hits` are limited by `limit`. `scanned` is always the total
number of entries in the capture. No match is `200` with `"hits": 0`.

Without `blobs=on`, a body a blob holds is not searched: a search reads the
capture's chunks and nothing else. With it, on a server with the `blobs`
feature, an entry whose URL and inline bodies do not match is matched by the
text of the blobs its `response.content` and `request.postData` refer to,
unless `in` is `url`. A server reads them only for an entry that can still
be a row, while the rows before it are fewer than `limit`, so that a search
whose inline matches fill its limit reads no blob. The reply adds two
counts:

| Field | Description |
|---|---|
| `blobsSearched` | The blobs whose text was searched. Each is read once, however many entries refer to it. A server that reads a few ahead of the entry it tests counts those too. |
| `blobsSkipped` | The blobs not searched: those past what a search reads at most, those that hold more bytes than their reference says, and those the project lacks |

A server bounds what one search reads, in blobs and in their bytes, and
counts what is past its bounds as skipped. Both servers here read at most
200 blobs, of 50,000,000 bytes in all by the `bytes` their references give,
and read no blob further than its reference says, so that a reference that
says less than its blob holds cannot take a search past them.

A blob that a body refers to in base64 (a response's `encoding`, a
request's `_encoding`) is not searched. An inline body is searched as its
text, base64 included, as in release 1.0. A server without
the feature ignores `blobs`, as any parameter it does not know. Without
`blobs=on`, a server may leave the two counts out, as both servers here do,
or give them as `0`.

### `view=chunks` and `view=chunk`

Optional; a server that offers them lists both in `views`. They return a
capture as it is stored, chunk by chunk, so that a reader that has already
read some of its chunks can fetch only those that are new or changed, rather
than the whole HAR.

`view=chunks` lists the capture's chunks in `seq` order:

```json
{
  "capture": "20260909-164200-checkout",
  "chunks": [
    { "seq": 1, "bytes": 48213, "pages": 1204, "events": 0 },
    { "seq": 2, "bytes": 51022, "pages": 0, "events": 0 }
  ]
}
```

| Field | Description |
|---|---|
| `seq` | The chunk's `seq`, as uploaded |
| `bytes` | The size of the chunk's entries, as stored |
| `pages` | The size of the pages stored with that `seq`, or `0` when it has none |
| `events` | The size of the events stored with that `seq`, on a server with the [`events`](#events) feature, or `0` when it has none. Always `0` on a server without the feature. |

`bytes`, `pages` and `events` are the sizes of what `view=chunk` returns for
that `seq`, in whatever form the server stores it. A reader that keeps the chunks it has
read compares them with the row it read a chunk at, and reads
the chunk again when they differ: a `seq` uploaded again with the same
entries and more pages, as when a client resends a chunk whose
acknowledgement was lost, changes `pages` alone. They are sizes, not
versions, so an upload that replaced a `seq`'s entries or pages with
different ones of exactly the same size would leave its row as it was. The
extension never sends one: when it sends a `seq` again, its entries and pages
are the ones it sent before, or differ in number, or are cut down to fit.

A capture with no chunks lists none. Producing the list must not require
reading the chunks or their pages: one listing of what is stored for the
capture is enough.

`view=chunk&seq={seq}` returns one chunk:

```json
{ "capture": "20260909-164200-checkout", "seq": 2, "entries": [ ... ], "pages": [ ... ] }
```

- `entries` are the chunk's entries as stored: as they were uploaded with that
  `seq`, by the last upload of it. [References](#references) to blobs are
  given as stored: a chunk view never puts a blob's content in their place.
- `pages` are the pages stored with that `seq`, which are the last non-empty
  `pages` uploaded with it, as stored, including the internal fields `_tabId`
  and `_startTs` that the HAR download removes; or `[]` when it had none.
- `events`, on a server with the [`events`](#events) feature only, are the
  events stored with that `seq`, as stored, `detail` included; or `[]` when
  it has none.
- `seq` is required, and must be an integer of 1 or more; anything else is
  `400`. A `seq` with no chunk stored is `404`.

The entries of every chunk, in `seq` order, are the entries of `view=index`
and of the HAR download, in the same order: entry `n` is the `n`th of them.
Their events, likewise, are the events of `view=events` and of the
download's `log._events`.

### `view=blob`

With the [`blobs`](#blobs) feature: `view=blob&digest=sha256:<64 lowercase
hex>` returns the bytes of that blob of the capture's project, as they were
uploaded, whether or not the capture refers to it. The capture must exist,
as for every view: an unknown capture is `404`. A `digest` that is missing
or is not a digest is `400`, and a blob the project does not have is `404`.

| Header | Value |
|---|---|
| `Content-Type` | `application/octet-stream`: a blob has no type, and what refers to it says what it is |
| `Content-Disposition` | `attachment` |
| `Content-Security-Policy` | A policy with `sandbox` and `default-src 'none'`, such as `sandbox; default-src 'none'`: opened as a page, it runs and loads nothing, and has no origin |
| `Cache-Control` | `no-store`, as on every response of the API, though a blob never changes: the secret is a header, and a cache keys a response on its URL, so a browser that kept a blob would give it to a later request without the secret. A `Vary` on the secret's header would have the cache store the secret, or its hash, beside the blob. |
| `Repr-Digest` | `sha-256=:<the digest in base64>:` (RFC 9530), which a client checks the bytes against |
| `X-Content-Type-Options` | `nosniff` |
| `x-netcapture-protocol` | `1` |

The bytes are the blob's, whatever form it is stored in; a server streams
them. A client checks them against the digest before it keeps them.

A server whose storage caches reads, as the application does on Vercel Blob,
can serve a blob for a short time after it was removed. Blobs never change,
so this is the one exception to reads reflecting completed writes.

### `view=events`

With the [`events`](#events) feature. Every event of the capture as a row,
in `seq` order and, within a `seq`, in the order sent:

```json
{
  "capture": "20260909-164200-checkout",
  "events": [
    { "n": 0, "seq": 1, "id": "q7m2xa.1", "kind": "navigate", "t": 1789208120412.7, "tab": 3, "url": "https://shop.example.com/cart" },
    { "n": 1, "seq": 2, "id": "q7m2xa.2", "kind": "click", "t": 1789208121004.3, "tab": 3 }
  ],
  "count": 2
}
```

- A **row** is the event as stored, without its `detail`, with `n` and
  `seq` first. `n` is the event's position in the capture, from 0, counting
  across `seq`s in order; `seq` is the chunk it was sent with. They replace
  any members of those names the event has. An event that is not an object
  has a row of `n` and `seq` alone.
- `after={n}`, optional, lists only the rows whose `n` is greater. It must be
  an integer of 0 or more; anything else is `400`.
- `count` is the number of events in the capture, with or without `after`.
- A capture without events has no rows, and a `count` of 0.

There is no other filter: clients filter rows themselves. Rows never carry a
`detail`, which can be large; `view=event` returns an event whole.

### `view=event`

With the [`events`](#events) feature. One event, whole, as it was sent:

```json
{ "capture": "20260909-164200-checkout", "n": 1, "event": { "id": "q7m2xa.2", "kind": "click", "t": 1789208121004.3, "tab": 3, "detail": { "...": "..." } } }
```

`n` is required, and must be an integer of 0 or more; otherwise `400`. An `n`
beyond the last event is `404` with the body `{ "error": "...", "count":
<events> }`.

### HAR download

```
Content-Type: application/json
Content-Disposition: attachment; filename="{id}.har"
```

```json
{
  "log": {
    "version": "1.2",
    "creator": { "name": "netcapture", "version": "1.0.1", "_protocol": 1 },
    "browser": { "name": "Chrome", "version": "<userAgent from the metadata>" },
    "pages": [],
    "entries": [],
    "_capture": { "...": "metadata" }
  }
}
```

- `entries` contains the entries of every chunk, in `seq` order. On a server
  with the [`blobs`](#blobs) feature, their bodies that blobs hold are put
  back ([Reads](#reads)), so that the file is a HAR whole in itself.
- `pages` contains the last received version of each page id, with the internal
  fields `_tabId` and `_startTs` removed.
- `_events`, on a server with the [`events`](#events) feature, contains the
  events of every chunk, in `seq` order, as stored, `detail` included, and
  their references to blobs as references. It
  follows `entries`, so that a download ends `...],"_events":[...]}}`. A
  capture without events has no `_events`, and downloads as it would from a
  server without the feature.
- Fields on entries that begin with `_` are preserved.
- `creator.name` and `creator.version` identify the server and are free-form.
  `creator._protocol` is the protocol version.

Servers should stream the file rather than assemble it in memory (see
[Streaming](#streaming)). Because each stored chunk is already a JSON array,
the file can be produced by concatenating chunk contents without parsing them,
and each `seq`'s stored events in the same way. A chunk whose bodies a blob
holds is the exception: it is read, and its entries are written with the
blobs' content in their place.

## Web UI (optional)

A server may provide a page for browsing captures and advertise its path as
`ui` in the capabilities response.

Requirements when `ui` is present:

- `GET {ui}` without a secret returns `200` with `Content-Type: text/html`.
- The response does not contain the secret or any capture data. The page obtains
  the secret from the user, and reads data through the API with the secret in
  the `x-netcapture-secret` header.
- The page never places the secret in a URL.

The page shows what recorded pages wrote. A server should serve it with a
`Content-Security-Policy` that runs only the server's own scripts and keeps
other sites from framing it (`frame-ancestors 'none'`), and with
`X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`, as
both servers in this repository do. Clients do not depend on these headers.

The application's snapshot viewer, `GET /view-token` and the routes under
`/view/`, is no part of the protocol: no client depends on it, the
conformance suite does not check it, and the reference server has none and
answers both with `404`. It is described in
[docs/architecture.md](architecture.md#snapshot-viewer) and
[SECURITY.md](../SECURITY.md).

## Storage layout

The protocol does not prescribe storage. Both implementations in this
repository use the following layout, on a filesystem or an object store:

```
captures/{project}/{id}/meta.json               metadata
captures/{project}/{id}/chunks/000001.json      entries of chunk 1, as received
captures/{project}/{id}/pages/000001.json       pages of chunk 1, if any
captures/{project}/{id}/events/000001.json      events of chunk 1, as received, if any (the events feature)
captures/{project}/{id}/refs/000001/{hex}.json  digests a chunk sent as seq 1 refers to, sorted: one file for each set sent, {hex} the SHA-256 of the file (the blobs feature)
blobs/{project}/sha256/{hh}/{hex}               a blob: {hex} its digest's hex digits, {hh} the first two of them (the blobs feature)
blobs/{project}/tmp/{random}.tmp                a blob being written, on a filesystem
blobs/{project}/sweep.json                      the mark of a sweep of the project, if one is under way: {"sweep": id}, and "at", when it was stored, where a removal waits from it
```

Chunk file names are `seq` zero-padded to six digits so that lexical order is
sequence order. Listings and project summaries are computed from this tree;
there is no separate index.

- **Blobs** are a tree of their own, beside `captures/` and never below it,
  where listings take the third segment of every path for a capture id. On a
  filesystem a blob is written whole under `tmp/`, flushed to disk and
  renamed to its address, which is atomic, once its bytes have been checked,
  and the directory is flushed after, so that a crash cannot leave the
  address holding fewer bytes; on an object store it is written to its
  address only once they have been checked. Both servers write every file
  so. A write the process was killed during leaves its file under `tmp/`,
  named `.tmp` as every temporary file is, so that walks of the tree skip
  it; the first blob a server process writes to a project removes the
  project's `tmp/` files that are over an hour old. The servers check
  a digest's form before it becomes part of a path, and keep the paths of
  blobs inside `blobs/{project}/` as they keep a capture's inside its own
  directory.
- **A sweep's mark** is one small object at a fixed key, so that a sweep's
  check is one read, and an operation's removal of it is one delete, however
  much the project holds. It is at no blob's address, and no listing counts
  it. Neither server waits for it, or reads it, when it writes.
- **Refs** are written before their chunk, and never overwritten: each set
  of references a `seq` is sent with is a file of its own, the digests
  sorted, as JSON, named by the SHA-256 of those bytes, so that the same
  set sent again is the same file with the same bytes. A `seq` sent again
  with other references, or with none, keeps the files it had; only
  deleting the capture removes them. Two uploads of one `seq` can overlap,
  as a resend racing the original whose acknowledgement was lost, and the
  chunk stored last can be either's, its events the other's: one refs file
  per `seq`, rewritten by each upload, could end as one upload's while the
  chunk is the other's, which no write order prevents without a lock. With
  a file per set, whichever chunk and events are stored, and whether or not
  a write failed in between, every blob they refer to is listed by a file
  of their `seq`. A file left by a `seq` sent again with other references
  can make a sweep keep blobs the stored chunk no longer refers to, for as
  long as the capture is kept, and never fewer than it refers to. Nothing
  below a capture is named `meta.json`.
- **At rest,** an object is stored either as it is or gzip-compressed.
  Every read in both servers tells the two forms apart by their first two
  bytes: an object that begins with `1f 8b`, gzip's magic number, which JSON
  and UTF-8 text never begin with, is the gzip of its content. The
  application stores chunks, events and blobs uploaded as `text` compressed
  while it offers the [`blobs`](#blobs) feature, and everything as it is
  without it; the reference server stores everything as it is. A blob whose
  own bytes begin with `1f 8b`, such as a body that is itself a gzip file,
  is therefore stored compressed by both, and read back as it was uploaded.
  The sizes in listings and in `view=chunks` are those of what is stored, and
  a directory written by either server can be served by the other.
