# Reports and export

The CLI's reports read every capture of a project and say what its traffic
shows: the endpoints the pages called, with their parameters, the shapes
of their bodies and where the values they were sent came from, the live
channels they opened, the screens a person saw, with what each offered,
and what of that no capture ever did. `export --format openapi` writes one
origin of them as an OpenAPI 3.1 document, `export --format wacz` one
capture as a WACZ file, which replay tools open offline, and `export
--format bundle` all of them, with each screen's snapshot, in one folder. This document
describes how they are computed, what they keep, and the formats they
write. [docs/cli.md](cli.md) has the commands.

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
- [Coverage](#coverage)
- [Live channels](#live-channels)
- [Rules](#rules)
- [Conventions](#conventions)
- [The inventory format](#the-inventory-format)
- [OpenAPI](#openapi)
- [Bundle](#bundle)
- [WACZ](#wacz)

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
`text`), as a server with the [`blobs`](protocol.md#blobs) feature holds
one, is read from its blob with `view=blob`, and put back as the body's
text, as the server's HAR download puts it back, when it is a body the
reports read, of at most `--max-body` bytes, 5 MB by default: an API
call's request body, and its response whatever its type says but an
image, audio, video or a font, since JSON is read whatever the type says
([Shapes](#shapes)); a document's HTML; never a static file's, as a
stylesheet or an SVG image, but for the end of a script or a stylesheet,
whose last 1 KB names its source map: its blob is read and hashed as it
comes, and only its last 1,024 bytes kept. Other bodies, and larger ones,
count as not seen. So the reports lose no body they read, at one more request per such
body, which a server that caches blobs, as one on Vercel Blob does,
answers from its cache. A body the same as one read lately, as a polled
response is, which a blob stores once for the project, is read once: the
reader keeps the bodies it read last, up to 32 MB of them, and gives every
entry that has one the same text. A blob's bytes are checked against its digest
before they are taken: a server that gives other bytes is an error, since
a server never stores a blob it has not checked, and one that gives more
bytes than the reference says is read no further, and its body counts as
not seen. So does a body whose blob the server lacks, which is marked
`_blobMissing`, as the server's download marks it, and every reference of
a server that does not list `view=blob`, as its download gives it.

At most 4 requests are in flight at once. Chunks are read 4 seqs ahead of
the one being digested, and no more than 64 MB of them past the first by
the sizes the chunk list gives, and each is held only until it is, so that
a capture is never held whole through the chunk views either. The bodies
a chunk needs read from their blobs come before the chunks after it, each
entry's as it comes, at most 4 entries ahead of the one being digested,
which is let go of once it is, so that a chunk's bodies are never held at
once. A request the
server answers with `429` or `503`, or that does not connect, is sent
again after the server's `Retry-After`, or after a backoff, up to 5 times,
and so is one for which the server sent nothing for 60 seconds, its head
or the next piece of its body ([Configure](cli.md#configure)): a HAR
download that stops halfway is an error, which says so. Once a report or
an export stops reading, as when it fails, the chunks read ahead are given
up.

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
  size of its entries, pages and events as `view=chunks` gave them, and what
  the next seq is read with: the screen each tab showed, and a URL a later
  document may be, a redirect's `Location` or one a page is titled with, by
  its template and its query names, never a value in it. Within one run a
  later document is compared with such a URL whole; a seq read on from
  the cache, as a capture still recording is, compares by the template and
  query names alone. Only the
  seqs that are new or changed are read again, with the seqs after them:
  digests are built in seq order, since data flows need earlier responses
  and screens earlier navigations. The cache keeps where values came from,
  never the values, so the seqs whose responses ended in the 30 minutes
  before the first one read are read again for them. A digest also names
  the stylesheets, fonts, images and media its chunk stored as blobs, by
  URL and digest, at most 2,000, which `netcapture snapshot` looks a
  snapshot's missing resources up in ([docs/cli.md](cli.md)), and what
  became of each other static file it fetched: its body kept in its entry,
  or why not, a redirect with where it led, at most 2,000, which `coverage
  --resources` reads (below); the algorithm is 5 since, and digests cached
  before are read again once.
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
method, sent as POST, when it is a method's name: as the entry's
`_methodOverride` names it, or, in a capture of release 1.0.0 or a HAR of
another tool, which has no such field, as its header or its urlencoded or
multipart body says ([Parameters](#parameters)). Statuses are counted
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
A form's fields are read from the `params` its HAR lists, else from its
text: HAR 1.2 makes the two exclusive, and a HAR of another tool may list
a form's fields without its text.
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

A screen is a page as a person saw it: an origin and the template of the
URL of a tab's top-level document, templated as paths are, a hash route
(`#/orders/42`, `#!/...`) included, which is templated as a path is too,
by its segments' shapes and by three siblings or more among the routes of
its document whose titles end alike or whose forms and buttons agree
(`#/posts/{slug}`); any other fragment is an anchor in the page. A request's screen is the one its tab showed when it started: with
page activity recorded, the last navigation of its tab, a single-page
app's routes included; without it, the document its HAR page loaded. A
request outside any tab, as a service worker's, is background. An
endpoint lists its screens with the calls made from each.

`screens` and `screen` say what each screen offered and what was done
there:

- **Visits**: each top-level document loaded, the document a redirect led
  to rather than the redirect, and with page activity each navigation that
  showed a screen (a load, a single-page app's route, a page restored from
  the back/forward cache, a tab open when recording started, a page Chrome
  had prerendered once it was shown), the more of the two in each
  capture. A document is an entry of the resource type `document`, or one
  with HTML when its HAR names no type, as Firefox's and a proxy's do; it
  is top-level when it is of its tab's main frame, else when it is the one
  its HAR page began with, so that a frame's documents and a worker's are
  none. A tab's main frame is the one its navigations name, or its first
  top-level document's; in a capture of release 1.0.0, which filed each
  document under the page before it and the first under none, the frame of
  the document whose URL a page is titled with. A document Chrome prerendered and never showed
  is no visit, nor a navigation to the screen the tab already showed, as
  an anchor in the page, though the query names of such a route count for
  the [coverage](#coverage) of the links to it.
- **What it offered**, read from the HTML of its top-level documents with
  a hand-written tokenizer, linear in the size of the body and with no
  regular expression that can backtrack, at most 5 MB and 20,000 tags a
  body (`cli/inventory/html.mjs`), and from the [outlines](events.md#outline)
  of its top frame:
  - its title, a template of its titles when they differ (`{…} – Blog`),
    and its first heading;
  - its forms: where they are sent, made absolute against the page's
    `<base>`, their method, the method a `_method` field asks for, their
    encoding, their fields by name and type, whether required, a select's
    options (at most 20), a file field's accepted types, the submitters
    that send them elsewhere (`formaction`, `formmethod`, `formenctype`),
    fields that belong to them by `form=`, and the fields that carry a CSRF
    token or a page's view state, by their names only; a form in a
    `<template>` is marked as such;
  - its links, by the template of where they go and the names of their
    query, never its values but the value of a parameter that routes the
    screen they lead to (`?page=settings`), with their texts, `rel`, `download`, and the
    method or the request a [convention](#conventions) gives them (Rails'
    `data-method="delete"`, htmx's `hx-post`); a `mailto:` or a `tel:` link
    by its scheme only, neither its address nor its text;
  - its clickable controls: buttons that submit no form, elements whose
    role is `button`, links to `#`, `#!` or `javascript:`, an element with
    an `onclick` attribute that holds no headings, controls, landmarks,
    lists or tables (as an outline decides), and what a convention makes
    clickable (`data-bs-toggle`, `@click`, `wire:click`, ...), each by its
    name, its numbers set aside (`Select post {n}`), with the element a
    convention says it opens (`#help`); and the buttons an outline shows,
    as those a script adds;
  - its URL attributes: an attribute of an element that is no link, whose
    value is a path of the page's origin or an http(s) URL, as
    `data-endpoint="/api/stats"`.

  A DOM snapshot, a document with `<meta name="nc-snapshot">`, is read
  through the `data-nc-href`, `data-nc-action` and `data-nc-formaction` its
  serializer moved its links to ([docs/events.md](events.md)), so that its
  facts are those of the page's HTML: an HTML body that is one, and the
  [`snapshot` events](events.md#snapshot) of a capture, the document of
  each snapshot of a top frame read from its blob with `view=blob`, on a
  server that serves it, within `--max-body`, as a document's HTML is
  ([Reading](#reading)). A single-page app's views, which its page's HTML
  does not hold, are read so: a route's snapshot gives the forms, links and
  buttons its script drew, on the screen of the route the snapshot was
  taken on. `screens` says how many screens were read from page HTML, how
  many from snapshots alone and how many from page activity alone.
- **What was done there**, with page activity: its clicks, by the role and
  the name of what was clicked, on the screen of the route the click was on and of the
  document the route is in; and its submits, by method and template.
- **What it calls and loads**: the endpoints and channels its requests
  reached, the stylesheets, scripts and fonts it loaded, with the source
  map each names (its `SourceMap` header, or the `sourceMappingURL` of its
  last 1 KB), and the latest outline, snapshot and screenshot of each
  capture, which `outline`, `snapshot` and `screenshot` read.
- **Evidence**: the first three documents or navigations that visited it,
  and the last, by capture.

A query parameter routes a screen, and is part of its name (`/index.php
?page=edit`), when it is on at least 80% of its visits, takes from 2 to 12
values, each a word, counted for it alone whatever values another
parameter takes beside it, and its values show different titles or forms; a
`route` rule names one whatever its visits say ([Rules](#rules)). A value
that is a number, an id or a token never routes, nor a field a person
types into a GET form sent to the screen, as a search's `q`, whose titles
("Results for smith") differ by what was typed.

A capture keeps the forms, links and buttons of at most 100 screens of
one family of siblings, paths alike but for one segment (`/posts/<slug>`,
each post a screen until siblings make them one): the others' visits,
titles and clicks are kept, and how many of their pages were not read is
counted (`more.pages`, "not all kept 900 more pages"), so that a blog of
thousands of posts makes digests smaller than their HTML.

What a page wrote is kept as a report may keep it: names and texts with
their whitespace collapsed, clipped to 80 characters (60 for a link's
text), a digest keeping at most 5 distinct ones of each, masked as [digests](#digests) mask
values, a word of them that is a token or a card number masked whatever
its length, and of a URL or a query written as text (an invite link shown
as `blog.example.com/join?token=...`) each path segment and each value that
is a token or is sent under a name that says so (`token=`,
`#access_token=`), its names kept; and printed escaped ([Text a page wrote](cli.md#text-a-page-wrote)); a field
by its name and type, never its value; a CSRF field by its name.

## Coverage

`coverage` lists what the project's screens offered and its captures
never did:

| Section | What it lists |
|---|---|
| never visited | A link whose target's template no visit showed, and no GET requested, with the names of its query: a visit with every name the link has follows it, whatever their values, so that `?page=2` no visit carried is a page never seen; but when its target's screens are routed by a query parameter, a visit of the screen of the link's value, so that `?page=settings` is never visited while `?page=list` was. A link to a hash route (`#/orders`) of a page that only captures without page activity visited is not known, and counted as such: a document's request never carries its fragment, and only a navigation shows a route |
| never submitted | A form whose method (its `_method`'s when it has one) and action's template no request was made with, and for a GET form none that sent one of its fields; a submitter that sends it elsewhere; a link or an element that a convention makes a request (`data-method=delete`, `hx-post`) none was made with. A form a submit was recorded of counts as submitted |
| partly | A form that was submitted, but some of whose fields no request of it sent, as its query names for a GET, its form or multipart fields for a POST; listed once for a document and its routes |
| never clicked | A button or a clickable anchor of a screen on which no click of its role and its name was recorded, its numbers and its case set aside: a link's role (a clickable anchor to `#` or `javascript:`) or one pressed (a button, a menu item, a tab, an element a script answers), so that a link and a button named alike are two; an outline's implicit button, which may be either, is the one the page's HTML names alike, else clicked by a click of either. One never clicked on a document's screen and on its routes', whose outlines show the same document, is listed once with each screen it is on; a click counts on the screen it was made on, and on the document's, and one made on the document's own screen counts on its routes too. This needs page activity: without a capture that recorded it, the section says it is not known, and a control seen only on screens visited without it, by captures that recorded none or on a site that was none of their page sites ([docs/events.md](events.md)), is counted as not known |
| downloads | A link with `download` never fetched |

`coverage --resources` lists instead, by screen, what the snapshots of
the screen named, in their documents, their frames' and their stylesheet
parts, by the resource layout (`../w/...`), that their resource map gave
no body for and no capture of the project stored; and the source map a
script or a stylesheet the screen loaded names, by its `SourceMap` header
or its last `sourceMappingURL`, that no capture fetched. Each with why:

| Reason | |
|---|---|
| loaded before Start | Never fetched, and every snapshot that named it was of a tab whose document was open when recording started: what it loaded then is not recorded (Reload open tabs at Start reloads it) |
| body unavailable | Fetched, and Chrome had discarded its body (`_bodyUnavailable`) |
| too large | Fetched, and its body larger than the capture kept |
| a redirect without a target | Fetched as a redirect, and where it led was never fetched, or it named nowhere |
| a lazy image that never loaded | Never fetched, and only images that load lazily (`loading=lazy`) named it |
| a source map never fetched | A source map no capture fetched: a page loads none of its own, only a person's DevTools does |
| revalidated, without its body | Fetched as a `304` that carried no body |
| body not kept | Fetched, and its body left out for another reason, as an image under Text only |
| no body recorded | Fetched, with no body recorded although it had one |
| failed | Fetched, and the request failed |
| never requested | Never fetched, for no reason the capture shows: a stylesheet's rule for a state never shown, or a resource Chrome served from its memory cache without asking the network |

A linked stylesheet's own `url()` and `@import` are not read: its body is
a static file's, which the reports never read but for its end
([Reading](#reading)), and what of it the page loaded is in the snapshot's
resource map. URLs are printed masked: a path segment that is a token,
and a query value sent under a name that says so, as a signed URL carries
one. Without a capture that recorded snapshots (Full site does), the list
is not known, and `coverage --resources` says so.

Links to another origin than the project's pages, unless a request of the
project reached them, `mailto:` and `tel:` links, and logouts (a path that
logs or signs out, or a button or a clickable anchor whose name or the
element it opens says so: Log out, Sign off) are counted as skipped and
never listed. A target that deletes, destroys or removes, by its method or
its path, and a button or a clickable anchor that does by its name or the
element it opens (Delete, Remove post 3), is listed and marked
`⚠ destructive`: coverage says what was not done, not that it should be.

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
attr data-bs-target opens #id           what a framework's attribute makes of an element
```

A path may be preceded by a method and begin with an origin, as `path POST
https://shop.example.com/carts/{token}/items`, to match those only; `{name}`
matches any one segment. `split` and `route` read `body:<$.path>`,
`query:<name>` or `header:<name>`, the value masked and clipped, and take
precedence over `_operation`. `ignore origin` takes a host or an origin.
`attr <attribute> <means>` adds an attribute to the [conventions
table](#conventions): `link`, `click`, `method`, `remote`, `opens`
(optionally followed by `#id`, which is what it means) or `request
<METHOD>`, as `attr data-post request POST`; an attribute of the table
named again takes the rule's meaning. `literal`, `split`, `route` and
`attr` decide what a digest holds, so changing them reads the project
again; `path` and `ignore` do not. A rule that cannot be read is an error
that names its line.

## Conventions

Frameworks make an element a link, a request or a control with attributes
of their own, which a page's HTML shows but its traffic does not. The
reports read them by a table, `cli/inventory/conventions.json`, which a
rules file extends with `attr` rules ([Rules](#rules)). An attribute
matches an entry by its name, or by its name and then a dot and
modifiers, as `@click.prevent` does.

| Means | The element | The table has |
|---|---|---|
| `link` | goes to the URL its value names, as a link does | `ng-href` |
| `request` | sends the entry's method to the URL its value names | htmx's `hx-get`, `hx-post`, `hx-put`, `hx-patch` and `hx-delete`, with or without `data-` |
| `method` | a link whose own `href` is sent with the method its value names | `data-method` (Rails), `data-turbo-method` (Turbo) |
| `remote` | a link its page fetches by script | `data-remote` (Rails) |
| `click` | is clickable, a control | `data-bs-toggle`, `data-toggle`, `x-on:click`, `@click`, `v-on:click`, `wire:click`, `ng-click`, and Stimulus's `data-action` when it names a click (`click->menu#open`) or no event |
| `opens` | opens the element of the page its value names (`#id`) | `data-bs-target`, `data-target` |

## The inventory format

`endpoints --format json` prints the project's inventory as
`netcapture-inventory/1`: JSON with every object's keys sorted, the same
bytes for the same captures and rules whatever order they are read in.

```json
{
  "format": "netcapture-inventory/1",
  "generator": { "algorithm": 5, "name": "netcapture", "version": "1.2.0" },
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
A static file's endpoint has `sourceMaps`, the templates of the source
maps it names, or `data:` for one inlined, when it names any: by its
`SourceMap` header, or by the `sourceMappingURL` in the last 1 KB of its
text, or of its blob, read within `--max-body`.

`screens --format json` prints `{ format, project, captures, screens }`,
`screen --format json` `{ format, project, screen }`. A screen:

| Member | Holds |
|---|---|
| `method`, `origin`, `path`, `routing` | The method its documents were loaded with most, the origin, the path template with its hash route, and the query that routes it (`page=edit`), or null |
| `visits`, `loads`, `navigations`, `captures`, `visitsWithActions` | Its visits, its documents and its navigations, in how many captures, and the visits of captures that recorded page activity there: on one of their page sites, or with an event recorded on it |
| `title`, `titles`, `headings` | Its titles' template, its titles and first headings with their counts |
| `from` | How many documents' HTML (`html`), outlines (`outlines`) and DOM snapshots of its top frame (`snapshots`) its facts were read from |
| `queries` | The query names its visits had, each a sorted list |
| `forms` | `name`, `method`, `override` (a `_method`'s), `action` (`{ origin, path, query }`), `enctype`, `count`, `inert`, `from`, `fields` (`name`, `type`, `seen`, `required`, `multiple`, `accept`, `options`), `submitters` (`name`, `text`, and a `method` and `action` of their own) and `tokens` |
| `links` | `method`, `origin`, `path`, `query` (names), `routing` (the query that routes the screen it leads to, `page=settings`, `*` for one of more values than a digest kept, or null), or `scheme` for a `mailto:` or a `tel:`, whose `texts` are always empty; `count` (on every visit), `most` (the most one page held), `captures`, `texts`, `via` (the attribute that made it one), `rel`, `download`, `remote`, `inert`, `from` |
| `controls` | `key` (its role's class, `link` or `press`, or `any` for an outline's implicit button the HTML does not name, and its name, as clicks are matched by them), `role`, `name`, `names`, `via` (`button`, `anchor`, `role`, `onclick`, `outline` or an attribute), `opens`, `href` (an anchor's `#`, `#!` or `javascript:`), `count`, `clicks` (on it and, for a document's screen, on its routes), `clicksHere` (while it showed itself), `seenWithActions`, `inert`, `from` |
| `attrs` | URL attributes: `element`, `attr`, `origin`, `path`, `query`, `count` |
| `clicks`, `submits` | How many clicks were recorded on it; its submits by `method`, `origin` and `path`, with `count` |
| `endpoints`, `channels`, `resources` | What it called (`method`, `origin`, `path`, `operation`, `calls`), the channels it opened, and the stylesheets, scripts and fonts it loaded (`type`, `origin`, `path`, `calls`, `sourceMaps`) |
| `latest` | The latest outline, snapshot and screenshot of each capture: `{ capture, kind, ref }` |
| `more` | What a digest did not keep, past its caps, by kind |
| `evidence` | `{ capture, ref }`, `r<n>` a document that `entry` reads, `e<n>` a navigation that `event` reads |
| `references` | What its snapshots named, in their documents, their frames' and their stylesheet parts, that their resource map gave no body for: `url`, masked as a report prints it (a path segment that is a token, and a query value sent under a name that says so), `snapshots` (how many named it), `lazy` (true when only images that load lazily did) and `before` (true when every one was of a tab open when recording started), at most 300, more counted in `more.refs`; `coverage --resources` says which no capture stored, and why |

`coverage --format json` prints `{ format, project, coverage }`:
`captures`, `screens` and `clicksRecorded` (the captures that recorded page
activity); `routesNotKnown` (the links to hash routes counted as not known);
`neverVisited` and `downloads`, each target with `method`,
`origin`, `path`, `query`, `routing`, `links`, `texts`, `on` (the screens with the
links, `{ origin, path, routing, count }`), `captures`, `destructive`,
`inert`; `neverSubmitted`, each with `kind` (`form`, `submitter` or
`link`), `method`, `origin`, `path`, `via`, `text`, `form`, `fields`,
`count`, `on`, `destructive`, `inert`; `partly`, each with `method`,
`origin`, `path`, `name`, `fields` and `on` (the screens it is on, a
document's and its routes', `{ origin, path, routing }`); `neverClicked`, each with `role`, `name`, `via`,
`href`, `opens`, `count`, `from`, `destructive`, `inert` and `on` (the screens it is on,
a document's and its routes', `{ origin, path, routing, count }`);
`controlsNotKnown`; and `skipped`: `external`, `schemes` and `logout`
counts.

`coverage --resources --format json` prints `{ format, project,
resources }`: `screens` (how many the project has), `snapshotted` (how
many of them a snapshot was read for), `captures`, `missing` (how many
lines in all), `byReason` (those lines by reason) and `resources`, a
screen with any, each with `method`, `origin`, `path`, `routing`, `more`
(the references its digest did not keep, when any) and `resources`: `url`,
masked, `reason` (`before-start`, `body-unavailable`, `too-large`,
`redirect-without-target`, `lazy`, `source-map`, `not-modified`,
`not-kept`, `no-body`, `failed` or `never-requested`, in the order of the
table in [Coverage](#coverage)), and `snapshots` (how many named it), or
for a source map `of`, the script or the stylesheet that names it.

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

## Bundle

`export --format bundle --out <dir>` writes a project's rebuild bundle:
what the reports know of it, and what its captures stored of what it
showed and loaded, in one new folder (design 12.5). `<id>` or `--capture`
limits it to captures, `--origin` to the screens and the API of an origin,
and the other report flags read as they read for a report.

```
screens/<screen>/screen.json      the screen whole, as `screen --format json` prints it
screens/<screen>/endpoints.json   the endpoints it called, the channels it opened, the files it loaded
screens/<screen>/outline.txt      its latest outline, as `netcapture outline` prints it
screens/<screen>/snapshot/        its latest snapshot, the folder `netcapture snapshot` writes
screens/<screen>/screenshot.webp  its latest screenshot
openapi-<scheme>_<host>.json      each origin's API, as `export --format openapi` writes it
channels.json                     the live channels, as `channels --format json` prints them
coverage.json                     coverage, and the resources never stored (`coverage --resources`)
scripts/<host>/<path>             each script a capture stored, by its URL's path
styles/<host>/<path>              each stylesheet, the same way
assets/<hex>.<ext>                each stylesheet, font, image and media file stored as a blob, by digest
urls.json                         each file of scripts/, styles/ and assets/: its URL, or URLs, and capture
```

A screen's folder is named by its method, host, path and routing query,
what is not a letter, a digit, `.`, `_`, `-`, `{` or `}` written `_`
(`screens/GET_blog.example.com_admin_posts_{postId}_edit`), and an
OpenAPI document by its origin's scheme and host
(`openapi-https_api.example.com.json`), so that `http://` and `https://`
of one host are two documents. A file of
`scripts/` and `styles/` is named by its URL's path, each segment so, a
path that ends with `/` as `index`, and a query as `.q` and 8 hex digits of
its hash; a path that is also a directory of another's, as `/js` is of
`/js/app.js`, or that another URL's path already is once made a name and
set in one case, is written beside it as `.~` and 8 hex digits of a hash
of its URL, which no URL's path makes, so that two URLs are never one file
and no file is a directory; one URL is written once,
from the newest capture that stored it. Its latest outline, snapshot and
screenshot are those of the newest capture that recorded one, read with
`view=events`, `view=event` and `view=blob`; the snapshot's resources
missing from its capture are looked up in the project's others, as
`netcapture snapshot` looks them up. A script or a stylesheet is one by
Chrome's type of it (`_resourceType`), or, in an entry of no type, as a
HAR of another tool such as Firefox or Playwright holds, by its response's
MIME type: `text/css`, or one that names `javascript` or `ecmascript`,
never by its URL. A script's or a stylesheet's body is
read from its blob, or, when its entry kept it, from the chunk that holds
it with `view=chunk`, each chunk once for all the bodies it holds, where
the reports' digests say it is, or with `view=entry`, which reads a
capture's chunks from its first up to the entry's, from a server without
chunk views; every blob is checked against its digest. A run reads the
reports from the cache, as every report does, and then these again: on
Vercel Blob, the events of each capture it takes an outline, a snapshot
or a screenshot from, a chunk read for each chunk that holds a script or
a stylesheet kept in its entry, and a blob read for each file, snapshot
document and part and screenshot. With `--secrets strip`, the default, the
outlines and snapshots of a capture not masked as it was recorded, which
hold what was typed as it was typed, are left out, and the summary counts
them; `--secrets keep` takes them. Screenshots, which are never masked,
are taken either way. `--examples masked` writes the OpenAPI documents'
masked examples, as `export --format openapi` does.

A server without the `events` feature gives no outline, snapshot or
screenshot, and one without `blobs` no snapshot, screenshot or asset;
`--file <path.har>` gives the reports, the scripts and stylesheets the
HAR holds, a download's bodies put back from their blobs among them, and
each screen's latest outline from its `log._events`, as a download and the
extension's Save .har carry them, an outline's nodes being held inline;
the snapshots and screenshots, which are blobs a server serves, it does
not give. It reads the file a body at a time, writing each as it reads it.
A directory that is not empty is refused.

## WACZ

`export <id> --format wacz` writes one capture as a
[WACZ 1.1.1](https://specs.webrecorder.net/wacz/1.1.1/) file: its requests
and responses as WARC/1.1 records, its WebSockets' frames, its DOM
snapshots and a thumbnail of each page, an index a replay tool looks them
up by, and the list of its pages, with the text each showed. [ReplayWeb.page](https://replayweb.page)
opens it offline and lets a person click through the pages as they were
recorded, as far as what was recorded allows ([Replay
limits](#replay-limits)). Version 1.1.1 and not the 1.2.0 draft, whose
package profile current replay tools refuse. The CLI writes the file
itself, in `cli/wacz.mjs`, with no dependency: its own ZIP writer and
CRC-32, the records, the index and the package.

### What it holds

```
archive/data.warc.gz      a response and a request record for each entry written, and resource
                          records of WebSockets' frames, DOM snapshots and thumbnails
indexes/index.cdx         the records' CDXJ index; index.cdx.gz and index.idx from 2,048 lines on
pages/pages.jsonl         the top-level documents loaded with GET
netcapture/capture.json   the capture's metadata and policy, and what the export did
netcapture/events.jsonl   its events, as --events chooses them, when there are any
netcapture/skipped.jsonl  every entry left out, and why, when one was
datapackage.json          the package: every file with its SHA-256 and size
datapackage-digest.json   the SHA-256 of datapackage.json
```

Every file is STORED in the ZIP, never deflated: a replay tool reads a
record from the WARC by its offset, and what is compressed already is not
compressed again. The WARC's entry carries a zip64 extra field whatever its
size, and the end records of zip64 are written when a size, an offset or
the number of files needs them. `datapackage.json` has `profile:
"data-package"`, `wacz_version: "1.1.1"`, the capture's label or id as
`title`, `created`, `software`, the first page as `mainPageUrl` and
`mainPageDate`, and `netcapture: { captureId, project, policy }`. A JSONL
file with no lines is left out: a reader of the package takes a `.jsonl`
for a table, and an empty one is none.

### Reading

The capture is read through the server's chunk views when it offers them,
else through its HAR download, a piece at a time by the splitter that
reads it for the reports ([Reading](#reading)), or from a local HAR with
`--file`, with no server or secret. The file is written as it is read, so
that memory holds the body being written, the chunks read ahead
([Reading](#reading)), and the index's lines. A body a chunk view gives as
a blob reference is read from its blob with `view=blob`, whatever its type
and size, as its entry comes, at most 4 entries ahead of the one being
written, and let go of once it is: never all of a chunk's bodies at once.
One the server lacks is left out as not read, and `skipped.jsonl` says
its blob is not on the server. A snapshot's documents and parts and a
screenshot's image, which the events only refer to, are read the same
way, through the HAR download too, on a server that serves `view=blob`,
each checked against its digest and read no further than its reference
says. A local HAR holds none of them, the extension's **Save .har** and
a server's download alike (a download puts back entries' bodies, never
events'), so from `--file` no snapshot or thumbnail is written, and the
summary says so. A capture's id, which record ids
derive from, is its listing's, or the `_capture.id` of a HAR, wherever
`_capture` is in its `log` (a server's download gives it before the
entries, the extension's **Save .har** after them), when it is a name as
the protocol allows one, else the HAR file's name.

### Records

Each entry is first read as the shared reader reads it
([Reading entries](cli.md#reading-entries)): a `304` that carries the body
Chrome kept is the `200` it stands for, and a live channel's handshake
and segments are one entry.

| Entry | Written as |
|---|---|
| An http(s) request answered with a whole body, or with a status that has no body by its definition: 1xx, 204, 205, 3xx (a redirect's hops included) and an answer to HEAD | A `response` record, then a `request` record with the same `WARC-Target-URI` (the URL without its fragment) and `WARC-Date` (to the millisecond), the request's `WARC-Concurrent-To` the response's id |
| A revalidated `304` with its body | As the `200` it stands for, with `WARC-JSON-Metadata: {"origStatus":304}` |
| A `206` whose range is the whole body | As a `200`, without its `Content-Range` |
| A WebSocket whose handshake was answered (`101`), its handshake and segments joined, or its one entry, as release 1.0.0 recorded a socket and Chrome DevTools saves one | Its handshake, as a `response` and a `request` record at the `http(s)://` URL it was made to, the response marked `WARC-Truncated: payloadNotAvailable`; then a `resource` record at its `ws(s)://` URL, `Content-Type: application/jsonl; format="cdp"`, `WARC-Concurrent-To` the handshake's response (below) |
| A DOM snapshot of a top frame (a [`snapshot` event](events.md#snapshot)) | A `resource` record of each of its documents, `text/html; charset=utf-8`, dated when it was taken: the top frame's at `urn:netcapture:dom:<url>`, and each frame's at `urn:netcapture:frame:<path>:<url>`, its index path in `window.frames` with dots (`1`, `0.0`), since a frame can have its parent's URL, as one a script wrote has, and two records of one URL in one millisecond are one to a replay tool (below) |
| The first screenshot of each page listed (a [`screenshot` event](events.md#screenshot)) | A `resource` record at `urn:thumbnail:<url>`, the page's URL as `pages.jsonl` gives it, `image/webp`, which ReplayWeb.page shows beside the page in its list |
| Anything else | Left out, and listed in `skipped.jsonl` ([What is left out](#what-is-left-out)) |

A response record also carries `WARC-Protocol` (`http/1.1`, `h2`, `h3`),
`WARC-IP-Address`, `WARC-Page-ID` (the entry's HAR page),
`WARC-Resource-Type` (Chrome's, in lower case), and
`WARC-Identified-Payload-Type` when the type Chrome read the body as is
not the type its header gives. Every record has `sha256:` payload and
block digests and an id of its own, `<urn:uuid:...>`, made from the
capture's id and the entry's place in it, so that the same capture exports
to the same records; `created`, the time the package says it was made, is
`SOURCE_DATE_EPOCH` when it is set, so that it exports to the same bytes.
Each record is a gzip member of its own, compressed at gzip's lowest level
when its type is compressed already (images but SVG, BMP and icons, audio,
video, WOFF fonts, archives and PDF), and at its default level otherwise.
A body that a later record repeats is written again: no `revisit`
records.

A `resource` record's index line has its URL as its key, its type as
`mime` and `status` `200`, as a replay tool answers one.

**A WebSocket's frames** are one line each, in the order of its segments,
as Chrome's debugger reports a frame: `{"ts": 1793110672.933, "type":
"send", "opcode": 1, "payloadData": "{\"type\":\"subscribe\"}"}`, `ts` in
seconds since the epoch as the capture recorded it, `type` `send` or
`receive`, a binary frame's `payloadData` in base64 (`opcode` 2). A frame
the capture kept cut short says `"truncated": true` and its length,
`"bytes"`; a frame left out of a segment to fit an upload is
`{"dropped": true}` in its place, so that line *i* is the channel's
frame *i*, as `_masked` places count them. A frame whose time is no time
of day, more than a minute before its segment began, has `ts` null:
release 1.0.0 recorded Chrome's monotonic clock, seconds since the
computer started, as the channels report reads it. This record is provisional:
WARC has no record type of its own for a WebSocket yet, and this follows
the shape proposed to IIPC (warc-specifications, proposal #115), which a
later version will follow if it changes. A replay tool does not play it
back ([Replay limits](#replay-limits)), but it holds the conversation for
whoever reads the archive. A socket whose handshake no `101` answered is
left out, and listed.

**A DOM snapshot's documents** are written as
[`netcapture snapshot`](cli.md) reads them, but for the archive: every
resource the layout names (`../w/<scheme>/<host><path>`) is the absolute
URL it stands for again, which a replay tool answers from the archive's
own records, its query after `?`; every part, a stylesheet of more than
16 KB or a canvas, is put back where it is named as a `data:` URL, a
stylesheet's own URLs made absolute first; and a frame's `../s/<hex>` is
the `urn:netcapture:frame:` URL of its document's record. Links and forms
stay where the serializer moved them (`data-nc-href`, `data-nc-action`):
nothing in the record navigates, and no URL of the site is made up for
what is not the site's. A part or a frame's document the server lacks is
left as the snapshot named it; a snapshot whose top document it lacks is
not written, and counted.

The records are written as their entries and events come, but a
WebSocket's, whose segments come apart, after the last entry: its frames
wait in a temporary file of their own until then, a segment at a time,
and its record is written from that file a megabyte at a time, so that a
socket kept open for an hour is never held whole; thumbnails, which need
the pages listed, are written last.

### Headers and bodies

- A text body, which Chrome decoded from its charset, is written as UTF-8,
  and its `Content-Type` says `charset=utf-8`, set or replaced. A base64
  body is written as its bytes.
- A response without a `Content-Type`, as Chrome reports a revalidated one,
  has the type Chrome gave its body.
- `Content-Encoding` and `Transfer-Encoding` are written as
  `x-orig-content-encoding` and `x-orig-transfer-encoding`, since the body
  is written decoded, and `Content-Length` is the body's length as written.
- HTTP/2's pseudo-headers (`:authority`, `:path`, ...) are left out, and so
  is a header whose value was recorded as `[redacted]`. A value's characters
  outside ASCII are percent-encoded as UTF-8, and its line breaks dropped.
- The status line is always `HTTP/1.1 <status> <reason>`, with the standard
  reason when the entry has none, as an HTTP/2 response has none.
- A request record's request line is the method and the URL's path and
  query as recorded. `Host` comes from the `Host` header, else HTTP/2's
  `:authority`, else the URL. Its body is the request's, its bytes when
  it was binary. A body that was not kept, as one too large to upload, is
  written empty, the record marked `WARC-Truncated: length`.

### Lookup keys

A replay tool finds a response by its request's URL and, for a POST or a
PUT, by its body as well: ReplayWeb.page turns the body into a query
appended to the URL, as warcio.js's `postToGetUrl()` does, and looks that
up. The index keys each request that is not a GET the same way, so that
the page replayed finds the response it was sent:

| Request `Content-Type`, up to its `;`, exactly | Query |
|---|---|
| `application/x-www-form-urlencoded` | The body |
| `application/json` | Its leaves, by key, `key.2_`, `key.3_`, ... when a key repeats; empty strings left out |
| `text/plain` | The same, the body read as JSON; empty when it is not JSON |
| `multipart/form-data` | Its simple fields |
| Anything else, `+json` types included | `__wb_post_data=` and the body in base64 |

The body is read as text, as ReplayWeb.page reads the request a replayed
page makes: a binary body, or one in another charset, gets the key the
lookup computes, which is not the base64 of its bytes that warcio.js's own
indexer writes. The key is the URL with `__wb_method=<METHOD>&` and the
query appended, the query cut to 4,096 characters as warcio.js's indexer
cuts it, and read through `decodeURI()`. The index line gives `method` and `requestBody`, the
query as the key has it. A boundary of a multipart form that holds a
character a regular expression gives a meaning to gives no fields: warcio.js
reads it as a pattern, which on a body of a page's making can take hours.
Golden vectors made once with warcio.js 2.4.12 and wabac.js 2.27.4, which
are not dependencies, pin the keys (`cli/tests/fixtures/wacz-keys.json`).
ReplayWeb.page looks up only a POST and a PUT by their bodies: a PATCH or
a DELETE replayed is looked up by its URL alone, and found when another
request to that URL is, or by fuzzy matching. Exact matching is best effort:
a body sent again with other values, as a timestamp, is found by fuzzy
matching when it is found.

### Index

`indexes/index.cdx` holds a line per response record,
`<urlkey> <timestamp> <json>`, sorted as bytes are:

- `urlkey` is the URL, or a POST's or a PUT's key, as warcio.js's
  `getSurt()` makes it: lower-cased, `www.` (and `www2.`, ...) dropped, the
  host reversed, the port kept, the query's arguments sorted;
- `timestamp` is `WARC-Date` in 17 digits, to the millisecond;
- the JSON has `url`, `digest` (the payload's, `sha256:<hex>`), `mime`
  (the response's type, without its parameters), `filename`
  (`data.warc.gz`), `offset` and `length` (of the record's gzip member in
  the WARC), `status`, and for a request that is not a GET, `method` and
  `requestBody`.

From 2,048 lines on, the lines are in `index.cdx.gz` instead, in gzip
blocks of 1,024 lines, and `index.idx` begins with `!meta 0
{"format":"cdxj-gzip-1.0","filename":"index.cdx.gz"}` and gives each
block's first key and time, with its `offset`, `length` and `digest` in
the compressed file. Two responses to one URL in the same millisecond are
one to a replay tool, which shows one of them.

### Pages

`pages/pages.jsonl` begins with `{"format": "json-pages-1.0", "id":
"pages", "title": "All Pages", "hasText": false}`, without which a replay
tool drops the first page, then lists each page of the capture whose
document was loaded with GET and is written as a `200`: `{ id, url, ts,
title, text }`, `id` its HAR page, `ts` its response record's `WARC-Date`,
`title` the page's, or its URL, and `text` what the latest DOM snapshot
written of the page showed, its top frame's text and then its frames',
which ReplayWeb.page searches its pages by; a page with no snapshot has
none, and the first line says `"hasText": true` when any page has. The
text is read from the snapshot's documents by the reports' tokenizer
(`cli/inventory/html.mjs`, `visibleText()`): the text of the body, a
declarative shadow root's and a textarea's included, without the head,
styles, a select's options, a template that is no shadow root's, or an
element `hidden` or `aria-hidden`, its whitespace collapsed, at most
100,000 characters, and as far as the tokenizer reads, 20,000 tags and
5 MB a document as the snapshot holds it, before its stylesheet and canvas
parts are put back in its record as `data:` URLs. What a snapshot holds is masked as it was recorded, so
its text is too. A page's document is the document request
filed under it that started when the page did, as the extension and
DevTools start a page, and when that is a redirect, the document its
`Location` leads to, hop by hop. In a capture whose entries have no
`_loaderId`, as one of release 1.0.0, which started a page when
its document was committed, titled it with its URL and filed the document
under the page before it, a page with no such document is listed at the
document of the URL it is titled with, in its tab, under the page itself
or the latest begun before it. A page is never listed at another of its
documents, such as a frame's: not listed are a page whose document was
not written, as one too large or not kept, which `skipped.jsonl` lists; a
single-page app's routes, which load no document; a page loaded by POST,
as a form's answer, which a replay tool cannot open on its own; and a tab
open before recording began, whose document was not recorded.

### What is left out

`netcapture/skipped.jsonl` has a line per entry left out, the entries of a
live channel as one, each with the same members: `n` (`netcapture entry
<id> <n>` reads it), `method`, `url`, `status`, `type`, `reason` and
`detail`. For a HAR given with `--file`, `n` is the entry's place in the
file, which in one written by **Save .har**, whose entries are sorted by
when they started, is not always its place on the server.

| `reason` | Entries |
|---|---|
| `failed` | A request that failed, or has no status; `detail` is Chrome's error |
| `preflight` | A CORS preflight, which the browser makes again itself |
| `too-large` | A body larger than the capture kept |
| `binary` | A body of a type that is not text, under Text only |
| `body-skipped` | A body not kept for another reason, which `detail` gives |
| `body-unavailable` | A body Chrome had discarded |
| `body-unread` | A body stored as a blob reference that was not read: its blob is not on the server, or the server does not serve blobs; `detail` says which |
| `no-body` | A response with no body recorded, although it had one |
| `not-modified` | A `304` without the body it revalidated |
| `partial` | A `206` that is part of a body |
| `ping` | A beacon, whose answer a page never reads |
| `eventsource` | An event stream, with how many segments and messages |
| `websocket` | A WebSocket whose handshake was not answered with `101`, with why, and how many segments and frames |
| `scheme` | What is not http(s), as `data:` and `blob:` |
| `invalid` | What is not a request: no HTTP method, or no time it started |

A response with no body is never written as an empty one: a replay tool
does not read `WARC-Truncated` on a response, and would serve the empty
body, which breaks a script or a stylesheet without a word.

### Secrets

A WACZ is a file, made to be opened and shared: by default it leaves out
what a capture holds of a person's sessions.

- With `--secrets strip`, the default, the `Cookie`, `Set-Cookie`,
  `Authorization`, `Proxy-Authorization`, `X-API-Key`, `X-Auth-Token` and
  `X-CSRF-Token` headers are left out of every record, and the network
  masker is applied again to every request, its URL, headers and body, to
  the URLs in a response's headers, as a redirect's `Location`, to the URLs
  `skipped.jsonl` lists and to the pages' titles
  ([Credential masking](extension.md#credential-masking)). In a capture
  recorded with Mask credentials off, that masks what the masker knows by
  its name, and card numbers by their digits, but not a credential sent
  under another name, which only what was typed, as the extension saw it,
  gives away.
- Of a capture whose policy does not say it was masked as it was recorded
  (`maskCredentials: true`), as one recorded with Mask credentials off or by
  release 1.0, `--secrets strip` also leaves what a person typed or chose
  out of its events: an `input`'s value, its choices and option, a prompt's
  answer and what an outline's fields hold are `{"masked": "export"}`, and
  the URLs of every event are masked as requests' are. The export cannot
  tell a credential's field from another, as the page agent tells it by the
  page, so it leaves every value out. What the page wrote, as titles,
  messages and names, is kept, as it is with masking on.
- The masker masks what a person types, never the tokens a server
  issues (session ids, bearer, access, refresh and id tokens, client
  secrets, API keys, CSRF tokens, OAuth `code` and `state`): requests,
  responses and URLs may hold them, as a session id in a URL, a refresh
  token or a client secret in the body of a token request, or the token in
  its JSON answer, which a request's masking would not keep out. Response
  bodies are written as recorded.
- Of a capture whose policy does not say it was masked as it was
  recorded, `--secrets strip` also leaves out its DOM snapshots, which
  hold what was typed as it was typed, and so the pages' text; the
  summary counts them. `--secrets keep` writes them.
- Screenshots are never masked, whatever Mask credentials says
  ([docs/extension.md](extension.md#snapshots-and-screenshots)): a page's
  thumbnail, its first screenshot, shows what its tab showed then, and is
  written with either flag.
- A WebSocket's frames the page sent are masked again as request bodies
  are with `--secrets strip`; the frames it received are written as
  recorded, as response bodies are.
- With `--events network`, the default, `events.jsonl` holds the page
  activity netcapture records (`session`, `navigate`, `tab`, `dialog`,
  `mark`, `gap`, the actions, `link`, `outline`, `snapshot`,
  `screenshot`), and leaves out storage, IndexedDB and log events, whose
  values routinely hold bearer and refresh tokens, and the events of other
  recorders, of which nothing is known.
- `--secrets keep` writes those headers, the requests and the events as
  recorded, and `--events all` every event. A WACZ written with either says
  in its `description` that it is a credential, and the CLI says so.
- A header whose name holds `x-netcapture-secret` is never written, whatever
  the flags: the server's own secret is no part of a site.

What the export removed, and what it did not, is in its summary and in
`netcapture/capture.json`. Open a WACZ in ReplayWeb.page, whose website
reads a file in the browser and sends it nowhere, or in its desktop app.
netcapture never shows a WACZ in its own web UI: a page replayed there
would run its scripts in the origin that holds the secret.

### Replay limits

- Live WebSocket and server-sent updates do not replay: the replay layer
  stubs WebSocket. A WebSocket's frames are in its record, to read; an
  event stream's are not written.
- A single-page app's routes are not pages of their own: one is reached by
  replaying its page and clicking through to it.
- A page loaded by POST cannot be opened from the page list.
- A subresource that was not recorded is answered with a 404, never fetched
  from the live site.
- A capture replays with the bodies it kept. Network only keeps text
  bodies up to 2 MB, so its pages replay without their fonts, images and
  large bundles; Full site, and Custom with Bodies All and No limit, keeps
  every body Chrome gives, up to 32 MiB each.
- A DOM snapshot is a record to read, not a page of the list: ReplayWeb.page
  lists the pages the capture loaded, and serves a snapshot's document
  when its `urn:netcapture:dom:` URL is asked for.

### ReplayWeb.page

A CI job of its own, which does not block a merge, opens a WACZ the
export writes in [ReplayWeb.page](https://replayweb.page) 2.5.3, its
release fetched from the npm registry when the job runs and checked
against the integrity the registry publishes, never a dependency of
netcapture and never kept (it is AGPL-3.0): `npm run test:replay`
(`test/replay/replaywebpage.mjs`), which needs the network and a Chrome.
ReplayWeb.page must list the page by its title, show its first screenshot
as its thumbnail, replay it styled from the archive with its image, find
it by a word only its snapshot's text holds and no page by one none holds,
serve the snapshot's document and the socket's frames from their records,
and ask for nothing but the local server. It opens a second WACZ, of a
capture the extension made in real Chrome, the Full-site walk of the
browser tests (`test/replay/fixtures/full-site.json`, which
`FULL_SITE_FIXTURE=1 node test/e2e/scenarios/full-site.mjs` writes again),
whose snapshot is as the serializer writes one, with frames, an iframe of
another site and parts inlined as `data:` URLs: it must list its page with
its thumbnail and serve its snapshot's document and that frame's from
their records. Its archive information shows
"2 invalid" under Validation for any WACZ it opens from a URL, ours among
them: it records the index's and the pages' hashes without checking them
then; `wacz validate`, in the validators' job, checks every hash.
