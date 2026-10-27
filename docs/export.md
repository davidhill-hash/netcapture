# Reports and export

The CLI's reports read every capture of a project and say what its traffic
shows: the endpoints the pages called, with their parameters, the shapes
of their bodies and where the values they were sent came from, and the
live channels they opened. `export --format openapi` writes one origin of
them as an OpenAPI 3.1 document. This document describes how they are
computed, what they keep, and the formats they write. [docs/cli.md](cli.md)
has the commands.

- [Where reports are computed](#where-reports-are-computed)
- [Reading](#reading)
- [The cache](#the-cache)
- [Digests](#digests)
- [Endpoints](#endpoints)
- [Path templates](#path-templates)
- [Parameters](#parameters)
- [Shapes](#shapes)
- [Data flows](#data-flows)
- [Screens](#screens)
- [Live channels](#live-channels)
- [Rules](#rules)
- [The inventory format](#the-inventory-format)
- [OpenAPI](#openapi)

## Where reports are computed

In the CLI, in the dependency-free modules of `cli/inventory/`, from the
captures a server stores. A server runs no heuristic and needs nothing new
for them: they read the views every server has, and the chunk views and
the list of projects when it offers them
([docs/protocol.md](protocol.md#viewchunks-and-viewchunk)); without the
list, the project of a server that has one is the one its listing names.
What they say is read from the traffic when it is read, not recorded: a
better heuristic in a later release reads every capture already recorded
better too.

## Reading

| The server offers | The reports read a capture through |
|---|---|
| `view=chunks` and `view=chunk` | its chunk list, then each chunk that is new or changed since it was cached |
| neither, as servers of release 1.0 | its HAR download, read a piece at a time |

The HAR download, and a local file given with `--file <path.har>`, are read
by an incremental splitter (`cli/inventory/har-split.mjs`), which gives each
entry, page and event as soon as it is complete, so that a capture of
hundreds of megabytes is never held whole. `--file` needs no server and no
secret.

Chunk views return entries as stored. A body stored as a blob reference
(an entry's `response.content` or `request.postData` with a `_blob` and no
`text`), as a server that stores large bodies once may hold it, is read
again whole with `view=entry&n=<n>`, which puts it back, when it is a body
the reports read, of at most `--max-body` bytes, 5 MB by default: an API
call's request body, and its response whatever its type says but an
image, audio, video or a font, since JSON is read whatever the type says
([Shapes](#shapes)); a document's HTML; never a static file's, as a
stylesheet or an SVG image. `n` counts entries across the chunks in seq
order, as `view=index` does. Other bodies, and larger ones, count as not
seen. So the reports lose no body they read, at one more request per such
entry. The entry `view=entry` gives is taken only when it is the chunk's,
by its start, method, URL and request id: an earlier seq that a capture
still recording sends again with other entries moves the `n` of those
after it. Its body then counts as not seen, and its seq is not cached, so
that the next run reads it again.

At most 4 requests are in flight at once. Chunks are read 4 seqs ahead of
the one being digested, and each is held only until it is, so that a
capture is never held whole through the chunk views either; the bodies a
chunk needs read again come before the chunks after it. A request the
server answers with `429` or `503`, or that does not connect, is sent
again after the server's `Retry-After`, or after a backoff, up to 5 times.

## The cache

```
$XDG_CACHE_HOME/netcapture/<server>/<project>/captures/<capture>/chunks/000004.json
$XDG_CACHE_HOME/netcapture/<server>/<project>/captures/<capture>/capture.json
$XDG_CACHE_HOME/netcapture/<server>/<project>/project.json
```

`XDG_CACHE_HOME` defaults to `~/.cache`. `<server>` is the first 12 hex
digits of the SHA-256 of the server's address; the secret is never part of
a path. Directories are created `0700` and files `0600`, and every file is
written whole and renamed into place.

- **A chunk's digest** (below) is kept under `chunks/`, by its seq, with the
  size of its entries, pages and events as `view=chunks` gave them. Only the
  seqs that are new or changed are read again, with the seqs after them:
  digests are built in seq order, since data flows need earlier responses
  and screens earlier navigations. The cache keeps where values came from,
  never the values, so the seqs whose responses ended in the 30 minutes
  before the first one read are read again for them.
- **A finished capture** is collapsed into `capture.json`, with the status,
  entries, chunks and bytes of its listing row. While they are what the
  listing says, and the algorithm, the rules that decide what a digest holds
  and `--max-body` are the same, the capture is not read at all: a project
  read again costs its listing. A capture read through its HAR download is
  cached the same way, and read again whole when its row changes.
- **`project.json`** holds what the last run of the whole project made of
  each path, for the notes of a template that changed since.

A capture the listing no longer has is removed from the cache when the
whole project is read; `rm` removes a capture's, and `cache --clear
<project>|all` a project's or everything this server's. `--refresh
<id>|all` reads captures again whatever is cached. A cache holds masked
facts of captures, not their bodies, but treat it as the captures are
([SECURITY.md](../SECURITY.md)).

## Digests

A digest keeps facts, and of values only what a report prints of them,
masked: at most 3 examples of a leaf, clipped to 80 characters, and up to 16
distinct short strings, which an enum is read from. A value is masked when
the network masker would mask it by its name or as a card number
([docs/extension.md](extension.md#credential-masking)), when it is under a
name that says csrf, xsrf, nonce, token, secret, session, signature, auth
or an API key, and when it is a JWT, or hex of 32 characters or more, or
base64 of 24 or more that mixes letters and digits, or a path segment of
the shape of a token ([Path templates](#path-templates)), as an invite or
a reset link carries; a UUID is an id, and kept. Cookie and
`Authorization` values are never kept, only the cookies' names and the
authorization scheme (`Bearer`, `Basic`, ...). Data flows record the
endpoint and the place a value came from, never the value.

## Endpoints

Each entry is one of:

| Kind | Entries |
|---|---|
| API call | XHR, fetch, a beacon (`Ping`), a request with an `_operation`, a document request with another method than GET or HEAD (a form posted), and a request of no type that is not a GET, or is answered with JSON or XML |
| document | a GET or HEAD of a document |
| static file | everything else: scripts, stylesheets, images, fonts, media |
| live channel | a WebSocket, an `EventSource` or a `text/event-stream` response ([Live channels](#live-channels)) |

Preflights, URLs that are not http(s) or ws(s), and requests whose method
is not an HTTP method's name (a letter, then up to 19 letters, digits, `_`
or `-`), as an imported HAR can hold, are passed over.
`endpoints` lists API calls; `--types all` adds documents and static files.
A URL requested as more than one of these, as a page loaded as a document
and fetched for its JSON, is one endpoint, an API call's when one of its
requests was one, else a document's: its calls, statuses and types count
every request, and its parameters, bodies and responses are its API
calls'.

An endpoint is a method, an origin, a path template and, when the requests
to one URL perform different operations, what tells them apart: a [split
or route rule](#rules), else the entry's `_operation`
([docs/extension.md](extension.md)), as `graphql:SearchProducts` or
`jsonrpc:cart.update`. A POST that asks for another method with a
`_method` field or an `X-HTTP-Method-Override` header is listed under that
method, sent as POST, when it is a method's name. Statuses are counted
after a revalidated `304` with a body is read as the `200` it stands for
([Reading entries](cli.md#reading-entries)); `0` is a request that
failed.

An origin with no document is listed as serving no pages; one with static
files only is counted, and listed with `--types all`.

## Path templates

A path's segments become parameters in three steps:

1. **Value shape**, when a chunk is digested: a segment that is surely a
   value is a parameter. Integers (more than 15 digits: `int64`, a string),
   UUIDs of any version, ULIDs, 24-digit hex ObjectIds, hex of 16 or more
   mixing digits and letters, ISO dates and date-times, prefixed ids such as
   `INV-00123` and `cus_9s8d7f6g`, tokens of 20 or more characters mixing
   letters and digits, and what [Digests](#digests) masks as a token
   whatever its name (a JWT, base64 with its `=` padding or `+` and `/`), so
   that a magic link's token is never part of an endpoint, a screen or a
   path in OpenAPI. A hashed file name, as `app.3f9a1c2e.js`, is an asset,
   and stays literal.
2. **Siblings**, when the project is merged: three or more literal segments
   in the same place of paths that otherwise agree, of one method and origin,
   become one parameter when two thirds of them look like values (digits,
   separators within them, mixed case, or 12 characters or more), none is
   reserved (`new`, `edit`, `create`, `search`, `settings`, `export`, `me`,
   `all`, `count`, `bulk`, `api`, `v1`, `v2`, ...), and their responses agree:
   the members of their JSON, two levels down, have an average Jaccard
   similarity of at least 0.6, or their documents' titles end alike.
3. **Rules**: a `path` rule names the template of the paths it matches,
   and a `literal` rule keeps the paths it matches as they are, whatever
   their segments' shapes, their siblings or a `path` rule say; they count
   as no sibling of the paths around them.

A template that differs from another only in the types of its parameters
merges with it, the parameter taking both, as `/posts/{postId}` for
`/posts/42` and `/posts/spring-update`. A literal path never merges with a
template: `/posts/new` stays beside `/posts/{postId}`.

A parameter is named after the segment before it, in the singular and in
camelCase, with `Id` when it is an identifier (`{orderId}`, `{lineItemId}`),
and otherwise `{slug}`, `{date}` or `{token}`; `{id}` when the segment
before it is none or a parameter, and a name used twice in a path is
numbered (`{id2}`). A path's parameters are named once for every method
that requests it, by a `path` rule when one names them, else by the shapes
of them all: `GET /reports/2026-10-01` and `DELETE /reports/1234` are both
`/reports/{reportId}`, as OpenAPI requires. When new captures turn a path
listed on its own into a template's, `endpoints` notes
`template changed: ... is now ...`.

`endpoints` names the templates by how they were made: `templates: 9 from
values, 2 from siblings, 1 from rules`.

## Parameters

An endpoint's parameters are its path's, its query's (a name sent twice in
one URL is `repeated`; brackets stay part of the name), its non-standard
request headers (not those every browser sends, nor `Authorization`, which
is counted by scheme), and its cookies, by name. Its request body is read
as JSON, urlencoded fields, or multipart parts (a file part by its type),
a field or a part sent twice in one body `repeated` as a query's name is.
Each parameter has its types and format, how many calls sent it of how
many, how many distinct values were seen (up to 16), masked examples, and
its [data flows](#data-flows). A value sent as text, in a query or a form,
is typed by what it holds: an integer, a number, a boolean, or a string.

## Shapes

The shapes of an endpoint's JSON request bodies, of its responses by
status and type, and of a channel's messages, are merged from every body
observed:

- each member with how many of the objects read had it: present in every
  one is required, otherwise `(optional)`;
- types as a union (`object|null`), and a format all the strings had
  (`date-time`, `date`, `uuid`, `email`, `uri`), or `int64` for an integer
  past 2^53;
- an enum by quicktype's rule: at least 10 values, fewer distinct than
  their square root;
- a map, for an object whose keys are numbers, UUIDs or hex, or 20 or more
  keys of one type: its values' shape, not its keys;
- array items told apart by a `__typename`, `type`, `kind` or `event` of at
  most 12 values: a tagged union;
- caps: 12 levels deep (`(deeper not read)`), 200 members per object, 1,000
  items per array, and 5 MB of body.

A body is read as JSON whatever its type says, after an XSSI prefix
(`)]}'`, `for(;;);`, `while(1);`, `{}&&`), as JSONP, or as NDJSON a line at a
time, each line observed as a body is, in the shapes and as a source of
data flows. A response with no body stored counts as not seen, never as
empty.

## Data flows

Within one capture, each value a request sends (a path segment, a query or
form field, a JSON leaf, a header, a cookie) of at least 6 characters, or
an integer of at least 4 digits, is compared with the values of the
responses that ended at most 30 minutes before it started (5 ms is allowed
for timestamps of whole milliseconds): their JSON leaves, `Location`
headers, `Set-Cookie` values, and an HTML document's `<meta>` tags and
hidden fields. Booleans, common words and masked values are not compared,
nor a value a response echoes of its own request, nor an operation's own
name. Each parameter's sources are reported most frequent first, with the
calls they account for of those that sent the parameter:

```
{orderId}  integer  14/14  ← GET /shop/api/orders 200 $.items[].id (8/14) · ← POST /shop/api/orders 201 $.order.id (4/14)
x-csrf-token  string  14/14  ← GET /shop 200 html meta csrf-token (14/14)
```

A flow is a recorded fact of equality, not of cause: a value can appear in
an earlier response by chance.

## Screens

A request's screen is the document its tab showed when it started: with
page activity recorded, the last navigation of its tab, a single-page
app's route and a hash route (`#/orders/42`, `#!/...`) included, templated
as paths are; without it, the document its HAR page loaded. A request
outside any tab, as a service worker's, is background. An endpoint lists
its screens with the calls made from each.

## Live channels

A WebSocket's or an event stream's entries, its handshake and segments, are
one channel, by origin and path template, counted once per channel opened
whatever seqs hold it. Its messages are counted by direction (`send`,
`recv`) and discriminator: a JSON message's `event`, `type`, `op`,
`channel` or `action`, a Socket.IO event's name, an event stream's event
name (`message` by default), else `json`, `text` or `binary`. Each has the
shape of its payloads and two samples, masked and clipped to 80 characters,
and the times of the first and the last, which are null for a capture of
release 1.0.0: it recorded a frame's time on Chrome's monotonic clock,
not as a time of day.

## Rules

`--rules <file>` gives what a person knows of an API that its traffic does
not show, one rule a line; `#` begins a comment.

```
path /posts/{slug}                      these paths are one template, with these names
literal /posts/archive                  this path is never templated
split POST /rpc by body:$.method        an endpoint per value of this part of the request
route /index.php by query:page          the same, for a page that routes by a parameter
ignore origin metrics.example.com       leave this origin out
```

A path may be preceded by a method and begin with an origin, as `path POST
https://shop.example.com/carts/{token}/items`, to match those only; `{name}`
matches any one segment. `split` and `route` read `body:<$.path>`,
`query:<name>` or `header:<name>`, the value masked and clipped, and take
precedence over `_operation`. `ignore origin` takes a host or an origin.
`literal`, `split` and `route` decide what a digest holds, so changing them
reads the project again; `path` and `ignore` do not. A rule that cannot be
read is an error that names its line, and so is an `attr` rule: it is for
the screen and coverage reports, which this version does not have.

## The inventory format

`endpoints --format json` prints the project's inventory as
`netcapture-inventory/1`: JSON with every object's keys sorted, the same
bytes for the same captures and rules whatever order they are read in.

```json
{
  "format": "netcapture-inventory/1",
  "generator": { "algorithm": 1, "name": "netcapture", "version": "1.2.0" },
  "project": "acme-shop",
  "captures": [{ "endedAt": "...", "entries": 1204, "id": "20260909-164200-checkout", "startedAt": "...", "status": "finished" }],
  "requests": 18412,
  "templates": { "rules": 1, "siblings": 2, "values": 9 },
  "origins": [{ "api": 31, "origin": "https://shop.example.com", "other": 12, "servesPages": true }],
  "endpoints": [ ... ],
  "channels": [ ... ],
  "capturesWithChannels": 9
}
```

An endpoint:

| Member | Holds |
|---|---|
| `method`, `origin`, `path` | The method, the origin and the path template |
| `operation`, `via` | What tells its requests apart, or null; the method it was sent as, for an override, or null |
| `kind` | `api`, `document` or `static` |
| `calls`, `captures` | How many requests, in how many captures |
| `statuses`, `types`, `mimes` | Counts by status, resource type and response type |
| `template` | `{ source, params }`: `literal`, `values`, `siblings` or `rules`, and each parameter's `name`, `index` among the path's segments, the `shapes` its values had and the step that made it one |
| `parameters` | Path, query, header and cookie parameters: `in`, `name`, `types`, `format`, `enum`, `seen`, `of`, `repeated`, `distinct`, `examples` and `flows` |
| `requestBody` | `kinds` (counts of `json`, `form`, `multipart`, `text`, `none`, ...), the JSON body's `schema` and `leaves`, the form or multipart `fields`, and the JSON leaves' `flows` (each with `at`) |
| `responses` | By status and type: `count`, `bodiesNotSeen`, `location` (how many had one), `formats` (how the bodies were read: `json`, `jsonp` or `ndjson`, else what they were, as `html` or `text`), `schema` and `leaves` |
| `auth` | Counts of the authorization schemes sent |
| `screens`, `background` | `[{ screen, calls }]`, most first, and the calls from no tab |
| `firstSeen`, `lastSeen` | ISO times |
| `evidence` | The first three requests and the last, `{ capture, n }`, by capture id then `n`: `netcapture entry <capture> <n>` reads one |
| `titleTails` | For a document: the ends of its titles, which siblings are compared by |

A flow is `{ from: { method, origin, path, operation, status, at }, count, of }`;
`at` is a JSON path (`$.items[].id`), `header:location`, `cookie:<name>`,
`html meta <name>` or `html input <name>`. A schema is JSON Schema 2020-12,
as OpenAPI 3.1 takes it, with the masked examples; `leaves` are the lines
`endpoint` prints.

A channel has `kind` (`websocket` or `eventsource`), `origin`, `path`,
`opened`, `captures`, `query` (the names its URLs had), `screens`,
`background`, `firstSeen`, `lastSeen`, `evidence`, and `messages`, each with
`direction`, `discriminator`, `count`, `firstSeen`, `lastSeen`, `schema`,
`leaves` and `samples`. `endpoint --format json` prints `{ format, project,
endpoint }`, and `channels --format json` `{ format, project, channels }`.

New members may be added to this format; a reader ignores those it does
not know. A change to what a member means is a new format name.

## OpenAPI

`export --format openapi` writes one origin's API endpoints as an OpenAPI
3.1.0 document; `--origin` chooses the origin when the project has more
than one. What it describes is what was recorded, not what the API allows:

- each path template is a path, its parameters declared, a path's
  required, a query's, header's or cookie's required when every call sent
  it, and a query name that is `repeated` an array of its values;
- request bodies as `application/json` with their schema, as
  `application/x-www-form-urlencoded` or `multipart/form-data` with their
  fields (a file part as a binary string, a `repeated` field or part an
  array), required when every call had one;
- responses by status, `Seen N times`, with their schemas, and a redirect's
  `Location` as a header;
- a GraphQL or JSON-RPC endpoint, whose operations share one URL, is one
  operation with each of them, its calls, bodies and responses, in
  `x-netcapture-operations`. Its parameters, bodies and responses are all
  of theirs: what only some sent is there, required when every one
  required it; a status is seen as often as all of them saw it; and the
  schemas of one place are `anyOf` theirs, as two operations can send or
  answer bodies of one shape;
- `securitySchemes` inferred from names only: an `Authorization` scheme, a
  header such as `X-API-Key`, a session cookie;
- `x-netcapture` on each operation: `calls`, `captures`, `screens`,
  `flows`, the `presence` of optional members (`"200 $.order.coupon":
  "2/13"`), `evidence`, and `via` for a method override; and on the
  document, the project and its captures;
- examples and enums only with `--examples masked`, and then the masked
  examples the inventory holds and the enums read from the values that were
  not masked. With `--examples none`, the default, the document holds no
  value recorded but a tagged union's tags, which name its variants, and
  what a split or route rule reads, which names an operation: an enum is
  read from values, and one user's email, sent in every call, is one.

`--out <file>` names the file, `<project>-<host>.openapi.json` in the
directory the CLI runs in by default, with any character of either that is
not a letter, a digit, `.`, `_` or `-` written `_`; `--out -` writes it to
standard output.
