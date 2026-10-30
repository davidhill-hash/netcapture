# Implementing a compatible server

Most users should deploy the server in this repository; see
[Self-hosting](self-hosting.md). This page is for cases where that is not
possible, for example when captures must be stored by an existing backend
written in another language.

Any server that implements the [protocol](protocol.md) works with the
extension, the CLI and the conformance suite. If you only need a different
storage system, implement a storage backend for the existing server instead;
see [Architecture](architecture.md#adding-a-storage-backend).

## Approach

1. Read the [protocol reference](protocol.md).
   [`reference-server/server.mjs`](../reference-server/server.mjs) is a complete
   implementation in a single file and is a useful model.
2. Implement the endpoints in the order below, running the conformance suite as
   you go. Each failing check names the behaviour that is missing.
3. Point the extension's **Server base URL** at the server.

```bash
NETCAPTURE_SECRET=... node cli/verify.mjs http://localhost:8080
```

`cli/verify.mjs` has no dependencies and requires only Node.js 22 or later. It
removes everything it creates but two blobs, on a server with the `blobs`
feature: the empty one and one of 70 bytes of text that names the suite, in
its project `zzzz-verify`, the same on every run. It sweeps only a project of
the run's own, `zzzz-verify-sweep-<random>`, which it leaves with no blob.
On a filesystem, remove the directories a sweep leaves empty, as both
servers here do, or every run leaves a few more, under a name of its own;
an upload to the project can be making them at that moment, and its
`mkdir`, open or rename then fails with `ENOENT` (or `ENOTDIR`), so make
them and write again when it does.

The sections for optional views and features run only when your server lists
them in its handshake. To check one before you list it, name it with
`--assume`: `--assume policy`, `--assume events` or `--assume blobs` for a
feature, `--assume chunks` for the chunk views. When every check passes, the
last line names what the run exercised.

## Suggested order

| Step | Endpoint | Conformance sections that should pass |
|---|---|---|
| 1 | Authentication, error format and response headers | `access`, `errors` |
| 2 | `GET /api/ingest` | `handshake` |
| 3 | `POST /api/ingest`: body decoding, size limit, name validation, `start`, `chunk`, `finish`, ignoring fields it does not recognise | `ingest`, `unrecognised fields` |
| 4 | `GET /api/captures`, including `limit` and `before` | `listing` |
| 5 | `GET /api/captures?view=projects` (optional, but the extension's project picker uses it) | `projects` |
| 6 | `GET /api/captures/{id}`: `index`, `entry`, `search` | `views` |
| 7 | `GET /api/captures/{id}`: HAR download | `download` |
| 8 | `DELETE /api/captures` | `cleanup` |
| 9 | Names made only of dots, refused on every route | `v1 clarifications` |
| 10 | Web UI (optional) | `web ui` |
| 11 | `GET /api/captures/{id}`: `chunks` and `chunk` (optional) | `chunk views` (`--assume chunks` before you list them) |
| 12 | Feature `policy` (optional): `features` in the handshake, `policy` kept with a `start` | `handshake`, `policy` (`--assume policy` before you list it) |
| 13 | Feature `events` (optional): a chunk's `events` kept by `seq` and counted in its reply, `view=events` and `view=event`, the join fields on index rows, `log._events` in the download, a `finish`'s count | `handshake`, `events`, `cleanup` (`--assume events` before you list it) |
| 14 | Feature `blobs` (optional): `have`, and `blob` checked against its length and digest before it is stored, per project; the `refs` count in every chunk reply, and each `seq`'s references kept; bodies put back in the HAR download and `view=entry`, `view=blob`, `view=search&blobs=on`, and `blob` on index rows; `view=blobs` a bounded page at a time, and the sweep, which removes nothing once its project is written | `handshake`, `blobs` (`--assume blobs`) |

The `blobs` section uploads two blobs a server must keep to the suite's
project, which every run stores at the same addresses: the empty one, as
text and as data, and a short text it reads back in the download,
`view=entry`, a search and `view=blob`. Otherwise it checks what a server
must refuse, the references a chunk counts, and references to blobs no one
uploads, and, in a project of the run's own, `view=blobs`, a page at a time and
with a `limit` of 1, and sweeps: that a chunk with references, a `blob` and a
`have`, each landing with the walk done, stop one with `409`, and a blob that
chunk refers to reads back, that a second sweep stops the first, that a
removal needs a whole walk, what else it refuses, and that it removes what it
names and no other, and after the capture is deleted, the
blob the capture referred to. Those it names are blobs the run uploaded,
never another project's. It checks what a sweep removed with `have`.
Check that blobs of every size and kind you accept are stored, at
their address and whole, and read back, with tests of your own, as
`reference-server/tests/blobs.test.mjs` and
`reference-server/tests/blob-reads.test.mjs` do for the servers in this
repository.

The `v1 clarifications` section checks requirements that the protocol
reference made explicit after servers were found not to meet them (see
[Versioning](protocol.md#versioning)). Its requests are chosen to be safe
against a server that still does not meet them, so the suite can be run
against one to find out. It reads before it writes, sends a `start` with a
dot-only name only once a `finish` with the same names was refused (a
`finish` writes nothing for a capture that does not exist, and these names
lead to one under a name unique to the run), and never deletes with a
dot-only capture id.

## Requirements that are easy to miss

**Ignore fields you do not recognise.** Do not validate an upload against a
closed schema, and do not refuse a `start` or `chunk` for a member the
protocol reference does not list: clients send fields added to version 1 after
your server was written, and must be able to upload to it. Store a chunk's
`entries` and `pages`, not the whole request body.

**List a feature only once all of it works.** A client that finds a feature
in `features` relies on all of it. A server without it is still a conforming
server.

**Drop a policy you cannot keep; never refuse the start.** A `policy` that is
not an object, or is over 4,096 bytes of compact JSON, is left out of the
metadata, and the `start` succeeds.

**Keep events by `seq`, and count them in every reply.** With the `events`
feature, a chunk's `events` replace whatever that `seq` had, and a chunk
sent again without events, or with `[]`, removes them. Every chunk reply has
`events`, `0` when there are none: a client that sent events and finds no
count stops sending them. Store each event as received, whatever its kind,
members or type, and never refuse a chunk for one; accept a chunk with
events and no entries. A row of `view=events` is the event without `detail`,
with `n` and `seq` replacing any members of those names; `n` counts across
`seq`s in order. Rows never carry `detail`, which can be large, and the
join fields on index rows (`page`, `frame`, `req`, `initiator`, `op`,
`target`) are what lets a reader match events to requests: leave out a
field the entry does not have, rather than sending `null`. A capture
without events downloads without `_events`.

**Check a blob before you store it, never after.** With the `blobs`
feature, decode `text` as UTF-8 or `data` as base64, check the length
against `bytes` and the SHA-256 against `digest`, and only then write the
bytes to the blob's address. Refuse a request with both `text` and `data`,
or neither. A `text` that is not well-formed Unicode, which clients do not
send, you may refuse, or hash as your JSON parser gives it to you, with
U+FFFD in place of each lone surrogate: what you store must hash to the
digest either way. A blob is
stored once, so one stored wrong stays wrong: every later `have` reports
it present. Write it so that it is never at its address half written, after
a crash either: on a filesystem, to a temporary file that you flush to disk
(`fsync`) before you rename it into place, and whose directory you flush
after, since a filesystem may otherwise keep the rename and lose the data;
on an object store, with a single write. Write refs files the same way: one
found empty would list nothing a sweep must keep. Remove, from time to time,
the temporary files that writes your process was killed during left, which
nothing else will. Accept a digest in one form only, `sha256:` and 64
lowercase hex digits, and check that form before the digest becomes part of
a path. Keep blobs per project: `have` answers for the request's project
alone, and an upload to one project is not found in another. Do not require
the capture to exist.

**Count references where the protocol defines them, and nowhere else.** A
reference is a `_blob` object with a well-formed digest and a `bytes`, on an
object that has no `text` member at all, in an entry's `response.content`
or `request.postData`, or anywhere under an event's `detail`. A `_blob`
beside a `text`, even `""` or `null`, in pages, or on the entry itself, is
not one. Put `refs`, the number of distinct digests, in every chunk reply,
`0` when there are none, and store a chunk with references to blobs you do
not have as it came.

**Keep each `seq`'s references, written before its chunk, and never
overwrite them.** They are how a server knows which blobs its captures
still refer to, and a sweep frees what they do not list. Two uploads of one
`seq` can overlap: a client resends a chunk whose acknowledgement it lost
while the server is still writing the original, and either upload's chunk,
or its events, can be the one stored last. On a filesystem or an object
store, write each set of references a `seq` is sent with as an object of
its own before the chunk, such as `refs/<seq>/<sha256 of its bytes>.json`,
and remove these objects only with the capture. Do not keep one object per
`seq` that each upload rewrites, as the union of what it had and what it
will have and then its own: an overlap can then end with one upload's
references beside the other's chunk, and a read of the union by each
upload can lose the other's. Naming the object by its digest makes a set
sent again the same object, with the same bytes, so that resends do not
add objects. A failure, or a `seq` sent again with other references, then
leaves a capture listing more references than its chunks have, never
fewer. In a database, replace them with the chunk in one transaction
instead.

**Keep blobs beside the captures.** Store them under a root of their own,
such as `blobs/<project>/`, never below `captures/<project>/`, where a
listing would take them for a capture; never name a file below a capture
`meta.json`. Blobs do not make a project: a project is listed while it has
captures.

**Read what you store in either form.** If you compress objects at rest, as
the application does while it offers blobs, tell the forms apart by gzip's
magic number, `1f 8b`, which JSON never begins with, and store a blob whose
own bytes begin so compressed, so that reading it does not unpack it.

**Put bodies back where clients of 1.0 read them, and only there.** With the
`blobs` feature, the HAR download and `view=entry` give each reference in an
entry's `response.content` or `request.postData` a `text`: the blob's bytes
as UTF-8, or in base64 when the object has `encoding: "base64"` or, as a
request's `postData` marks a binary body, `_encoding: "base64"`. Keep its
`_blob`, and for a blob the project lacks add `_blobMissing: true` and no
`text`. Leave references under events' `detail`, and everything in the
chunk views and with `view=entry&blobs=refs`, as stored. Write a body as you
read its blob, never whole: decode UTF-8 with a streaming decoder, which
keeps a character cut across two pieces for the next, keeps a byte order
mark (`ignoreBOM: true` in JavaScript), and escape each piece as JSON
escapes a string, which comes to escaping the whole text; write base64 in
groups of three bytes. Parse only a chunk whose text holds `"_blob"`, and
splice every other as it is stored. Answer `view=blob` with the headers the
protocol reference lists, its `sandbox` policy among them, and a search
with `blobs=on` with `blobsSearched` and `blobsSkipped`, reading each blob
once, only for an entry that can still be a row, and within bounds of your
own, in blobs and in bytes (both servers here read at most 200 blobs and 50
MB a request, and no blob further than its reference says). Index rows of an entry with a body in a
blob say `hasBody` or `posted`, and `blob: true`.

**Sweep only when asked, and never a project that is being written.** A
sweep removes blobs a client names, after it has walked the project, and
nothing else removes a blob: not deleting a capture, and not a timer. A server
cannot tell what a whole project refers to in one request, but it can hold a
client to having made the walk: put the sweep's id in the walk's cursors, so
that a walk of a sweep runs from its first page, and say `walked` on its last
page, as both servers here do with an HMAC of the project and the sweep's id
under the secret, which costs no storage. Refuse a removal without it with
`400`. Do not store that the walk ended by writing the mark again: a write that
removed the mark while the last page was read would be undone. A store that can
tell what is referred to in one query, as a database can, should check that
too: see the `NOT EXISTS` below. Every
request of it, like every request you serve, does a bounded amount of work,
however much the project holds. Answer `view=blobs` a page at a time: at most
a listing's worth of blobs, or one listing of the project's objects and a
bounded number of refs objects, with a `cursor` that says where the next page
begins (both servers here read at most 200 refs objects, and 2 MB of them, or
one larger). Put in the cursor only what you need to go on from: the last
key you gave, not a position, which a capture deleted between two pages
would move. A page that fails to read a refs object fails, with no rows
from it: one read as listing nothing would free the blobs its chunk refers to.
A store's rate limit is the exception, as it says nothing of what is stored: a
page that has read some answers those with a cursor after the last it read,
or a first walk of a large project would read one page again and again,
spending the limit on what it has read already.
A refs object that is gone when you read it belonged to a capture deleted
since you listed it: leave it out, but only on the word of the store itself.
A cache can keep a not-found for a key that has been written again, so read
past the cache before you take a listed object for gone. A listing that says
it has more and gives no way to it fails the page too.

A second walk cannot show that nothing was written during the first, as it
takes as long, so a sweep keeps a mark: one small object at a fixed key, with
the sweep's id. Beginning a sweep stores it. A `chunk` with references, a
`blob` and a `have` remove it, unconditionally and with no read: when they
begin, and the first two again once they have stored what they carry, before
the chunk is. A `start`, a `finish` and a `chunk` with no references cannot
add a reference, and need make no call for a sweep: on a store that limits how
fast it is called, that is a call a recording does not spend.
The second removal is what stops a sweep that began while the write was under
way, whose walk may have gone past where its refs landed. Store the blob or
the refs first, then remove the mark, in that order, and fail the operation
when the removal fails: a chunk that was not stored refers to nothing. A
removal reads the mark, past any cache, immediately before it removes
anything, and answers `409` with `Retry-After` when it is gone or another
sweep's; reading it as there when it could not be read would remove blobs on
no evidence, so fail the request instead. Remove at most 1,000 blobs a
request.

That second removal has to come before the sweep's last check, and nothing
makes a slow write hurry, so a sweep has to wait out every operation that began
before its mark. With one process, count the operations of each project from
when you have read the request to when you answer, and answer a removal `409`
while the count is not zero: both servers here do, so run one of them per
directory. Where processes cannot see each other, as on a serverless platform,
wait out the longest one can run: keep the time in the mark, and answer `503`
with `Retry-After` until that has passed, as the application does on Vercel
Blob, where the wait is the 60 seconds a function may run and ten more. Then
take that time before you store the mark and refuse a mark that took long to
store, or a write that began in between outlasts the wait.

Test the races by making a write in each gap of a sweep, as
`reference-server/tests/blob-sweep.test.mjs` does over HTTP, and before each
storage call, as `lib/tests/blob-sweep.test.mjs` does, and hold a write at the
store while a whole sweep runs beside it, as both of them do.

**Replace chunks; never append.** Store each chunk at
`(project, captureId, seq)` and overwrite on a repeated `seq`. In a relational
database this is an upsert on that key. Do not assign sequence numbers on the
server.

**Enforce the size limit after decompression.** Count bytes as they leave the
decompressor and stop when the limit is exceeded. `Content-Length` reports the
compressed size and must not be used for this check.

**Close the connection after a `413`** sent before the whole body was read,
with `Connection: close`. The rest of the body is otherwise left on the
connection, and the client's next request on it waits for the server's
keep-alive timeout.

**Reject invalid names, including names made only of dots.** Do not strip or
replace characters. The name pattern is the protection against path traversal,
and it admits `.`, `..` and `...`, which must be rejected separately: see
[Names](protocol.md#names). A server that accepted them could be made to delete
every capture it holds with a single request.

**Keep every storage path inside its capture.** Where a name becomes a path or
a key, check the result: resolve it and confirm that it lies inside the
capture's own location, as `lib/storage/fs.ts` and
`reference-server/server.mjs` do. For an object store, refuse a key with a `.`
or `..` segment, including one returned by a listing, as `lib/storage/blob.ts`
does: an object store's API usually carries the key in a URL path, which
resolves those segments. Leave out of every listing a file or object whose
path or key has a segment that is not a valid name, as all three do:
otherwise a capture that an earlier version stored under a name such as `...`
is listed under a project that no request can open or delete.

**Deny access when no secret is configured.**

**Compare the secret in constant time** using fixed-length digests, as shown in
the protocol reference.

**Order listings by id using byte-wise comparison.** Do not order by storage
path, which groups captures by project, and do not use locale-aware collation.

**Pad chunk names** if your storage lists keys lexically, so that chunk 10
sorts after chunk 2.

**Check that `n` is present** before converting it to a number in `view=entry`.
In many languages a missing value converts to `0`.

**Keep bodies out of the index.** Index rows contain only the summary fields.

**Answer the chunk views from storage as it is.** `view=chunks` needs only a
listing of the chunks and their pages, with their sizes; `view=chunk` returns
the stored text of one chunk and its pages without parsing it. In a relational
database, `bytes` and `pages` are the lengths of the stored `entries` and
`pages` text, `pages` 0 when there are none. Both are listed because a reader
rereads a chunk when either changes: a resent chunk can change its pages
alone. Advertise `chunks` and `chunk` in
`views` only once both work: a client that finds them there uses them instead
of the HAR download.

**Stream large responses.** Concatenate stored chunk text to produce the HAR
file, then, with the `events` feature, each `seq`'s stored events text for
its `_events`; process chunks one at a time for the index and search views,
and events one `seq` at a time for `view=events`, writing each one's rows
into the response before reading the next. A buffered index
of 10,000 rows is over 4.5 MB, which some hosting platforms refuse to send.
Totals such as `count` can follow the rows, since clients do not depend on the
order of members. If a read fails after the response has begun, close the
connection rather than end the response, so that the client sees the error.
Tell a chunk or a `seq`'s events that are not stored from ones that could not
be read: never pass over the second as if they were empty.

**Send the protocol header on errors** as well as on successful responses.

**Advertise a chunk limit the whole path supports.** If a proxy or hosting
platform limits request bodies, set `maxChunkBytes` below that limit.

**Do not cache reads.** Captures are read while they are being written.

**Allow long responses** on the download route. Large captures take time to
transfer.

## Storage model

The reference layout is described in the
[protocol reference](protocol.md#storage-layout). An equivalent relational
model:

```sql
CREATE TABLE captures (
  project  text NOT NULL,
  id       text NOT NULL,
  meta     jsonb NOT NULL,
  PRIMARY KEY (project, id)
);

CREATE TABLE chunks (
  project  text NOT NULL,
  id       text NOT NULL,
  seq      integer NOT NULL,
  entries  text NOT NULL,   -- JSON array, stored as received
  pages    text,            -- JSON array, or NULL
  events   text,            -- JSON array, stored as received, or NULL (the events feature)
  PRIMARY KEY (project, id, seq)
);
```

Store `entries` and `events` as text rather than as parsed JSON so that the
HAR download can concatenate them without re-serialising. Set `events` to
NULL when a chunk arrives without events. Derive the project list from
`captures`; do not maintain a separate projects table. A `start`'s `policy`
and a `finish`'s `events` count are part of `meta`.

With the `blobs` feature, two more tables: the blobs of each project, and
the digests each chunk refers to, replaced with the chunk in the same
transaction.

```sql
CREATE TABLE blobs (
  project      text NOT NULL,
  digest       text NOT NULL,   -- sha256:<64 lowercase hex>
  bytes        bigint NOT NULL,
  data         bytea NOT NULL,  -- written only once checked against digest and bytes
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project, digest)
);

CREATE TABLE refs (
  project  text NOT NULL,
  id       text NOT NULL,
  seq      integer NOT NULL,
  digest   text NOT NULL,
  PRIMARY KEY (project, id, seq, digest)
);
```

`have` is a lookup in `blobs` by `(project, digest)`. Inserting a blob that
is already there is not an error: the digest names the same bytes. Set
`uploaded_at` again when it is uploaded again, so that a sweep's grace
counts from its last upload.

A page of `view=blobs` is a query with a key to go on from: `SELECT digest,
octet_length(data), uploaded_at FROM blobs WHERE project = $1 AND digest > $2
ORDER BY digest LIMIT 1000`, and then the distinct digests of `refs` the same
way, with what you last gave as the cursor.

A sweep's mark is a number here. Count the project's writes, and take a lock
that every write of the project takes too, such as
`pg_advisory_xact_lock(hashtext(project))`, so that a write being made when
the sweep checks is committed before it, its references with it, or made
after. Every `chunk` with references, `have` and `blob` of the project, in
its transaction:

```sql
SELECT pg_advisory_xact_lock(hashtext($1));
INSERT INTO project_writes (project, writes) VALUES ($1, 1)
  ON CONFLICT (project) DO UPDATE SET writes = project_writes.writes + 1;
```

with `project_writes (project text PRIMARY KEY, writes bigint NOT NULL)`,
a count that nothing lists projects from. Beginning a sweep adds one to that
count, so that a second sweep stops the first, and answers it, as a string, as
the sweep's id. A removal, in one transaction, takes the lock and
reads the count again: when it differs, a write was committed since the sweep
began, so roll back and answer `409` with `Retry-After`. Otherwise remove
what the client named, and since you can, what it named and something does
refer to stays:

```sql
DELETE FROM blobs b
 WHERE b.project = $1 AND b.digest = ANY($2)
   AND NOT EXISTS (SELECT 1 FROM refs r WHERE r.project = b.project AND r.digest = b.digest)
RETURNING b.digest;
```

A write that arrives while the removal holds the lock waits for it, and is
the write after the last check that no sweep sees, as on the other
storages: a chunk then refers to a blob the project lacks, which reads
mark `_blobMissing`.

## Web UI

The web UI is optional. If you provide one, follow the requirements in the
[protocol reference](protocol.md#web-ui-optional): serve a static page that
contains no data, obtain the secret from the user, keep it in `sessionStorage`,
and send it only in the `x-netcapture-secret` header. Download captures with
`fetch` and a Blob URL rather than a link, because a link cannot carry the
header. Insert API values into the page as text, not HTML: they come from
the pages that were recorded. Serve the page with a Content-Security-Policy
that runs only your own scripts and keeps other sites from framing it
(`frame-ancestors 'none'`), and with `X-Content-Type-Options: nosniff` and
`Referrer-Policy: no-referrer`, as both servers in this repository do: the
reference server names its page's one script and style sheet in the policy
by their hashes, and the application gives each page a nonce
([architecture](architecture.md#server)).

Showing a recorded page is optional too, and no part of the protocol: the
application's snapshot viewer is [described in the
architecture](architecture.md#snapshot-viewer). Never show one on the origin
that holds the secret without a sandbox: what a snapshot holds was written by
a page. If you serve what captures recorded from a second origin, name it in
the handshake as `viewOrigin`, so that clients record nothing there.
