# CLI

`netcapture` lists, inspects, searches, downloads, imports and deletes captures
on a netcapture server, and reads the page activity they recorded. It is a
directory of Node.js modules with no dependencies, run from a clone of the
repository, or through `npm link` as below. It is not a single file to copy:
`cli/netcapture.mjs` runs the commands in `cli/commands/`, which share the
modules in `cli/lib/`, and imports the extension's `extension/policy.js`,
which defines the recording policy it prints.

- [Install](#install)
- [Configure](#configure)
- [Commands](#commands)
- [Working with large captures](#working-with-large-captures)
- [Reading entries](#reading-entries)
- [Text a page wrote](#text-a-page-wrote)
- [Exit status](#exit-status)

## Install

Requires Node.js 22 or later.

```bash
git clone https://github.com/davidhill-hash/netcapture.git
cd netcapture
npm link            # makes `netcapture` available on your PATH
```

Without linking, run it as `node cli/netcapture.mjs`.

## Configure

| Setting | Source, in order of precedence |
|---|---|
| Server address | `--url <address>`, then `NETCAPTURE_URL` |
| Secret | `NETCAPTURE_SECRET` |
| Default project for `import` | `--project <name>`, then `NETCAPTURE_PROJECT`, then `default` |

Environment variables can also be placed in a `.env.local` or `.env` file in the
root of the clone. There is no default server: if no address is configured, the
CLI exits with an error.

The secret is sent in the `x-netcapture-secret` header. It is never placed in a
URL.

```bash
export NETCAPTURE_URL=https://netcapture.example.com
export NETCAPTURE_SECRET=...
netcapture status
```

## Commands

Flags may appear before or after the command. Every command accepts `--url`.

### `projects`

Lists projects with their capture count, total size and newest capture.

```
$ netcapture projects
acme-shop              12 captures   84.1M  newest 20260909-1642
blog                    3 captures    1.0M  newest 20260811-0930
```

### `list [--project <name>] [--limit <n>] [--before <id>]`

Lists captures, newest first. Without `--project`, captures from all projects
are listed. `--limit` defaults to 50 and is capped at 200 by the server.
`--before` returns captures older than the given id, for paging.

Each capture's line names what the extension recorded it with, from its
policy (see `index`): Network only, Custom, or `policy not recorded` for a
capture without one, such as one recorded by release 1.0 or kept by a server
without the [`policy` feature](protocol.md#policy). A capture that recorded
page activity on a server with the [`events` feature](protocol.md#events)
also gives the number of events its client recorded, once it is finished
(see `events`): more than `events` lists means that some did not reach the
server.

```
$ netcapture list --project acme-shop --limit 3
20260912-101500-blog-admin  [acme-shop]
  2026-09-12 10:15    944 requests    213 events    7.3M  Custom  walk through admin
20260909-164200-checkout  [acme-shop]
  2026-09-09 16:42   1204 requests   11.0M  Network only  checkout 500
20260908-101500-login  [acme-shop]
  2026-09-08 10:15    312 requests    2.4M ● recording  policy not recorded  login redirect loop
```

### `index <id> [--grep <regex>] [--limit <n>]`

Prints what the capture recorded, then one line per request: index, status,
method, duration, size and URL. `--grep` filters by URL (case-insensitive
regular expression).

The first line is the capture's policy, the settings the extension pinned
when recording started ([docs/extension.md](extension.md#the-policy)): the
preset, which response bodies were kept and the largest, what was chosen but
not recorded and why, whether credentials were masked, and whether cookies
and auth headers were redacted. A request without a body, or a request that is not there, can then be told from
one that was never recorded. The largest body is printed exactly, in the
units Settings offers caps in: `2M` is 2,000,000 bytes, and `32MiB` is
Chrome's own ceiling of 33,554,432 bytes, which a capture recorded with No
limit prints as `≤32MiB (no limit)`. Any other size is printed in bytes. A capture without a policy prints
`policy: not recorded`, with the `bodies` its start sent when it has one.
What another client wrote into a policy is printed with control characters
escaped.

```
$ netcapture index 20260909-164200-checkout --grep /api/
policy: Network only · bodies text ≤2M · credentials masked · cookies kept
3 of 1204 requests
  212  200 GET        41ms   1.2K  https://shop.example.com/api/cart
  214  500 POST      138ms   4.1K  https://shop.example.com/api/checkout
  215  200 GET        22ms   310B  https://shop.example.com/api/session
```

### `entry <id> <n>`

Prints one HAR entry as JSON, including headers, POST data and the response
body. `<n>` is the index shown by `index` and `search`.

A row of a live channel, a WebSocket's or an `EventSource`'s handshake entry
or any of its segments, prints the whole channel: its entries joined as
[Reading entries](#reading-entries) says, with `_segments` the number joined,
so that frame `i` of its `_webSocketMessages` is the frame a value link
names `ws:<i>`. It finds them by the index rows that share the channel's
request id (`req`), tab and type, which a server with the
[`events` feature](protocol.md#events) gives; on a server without it, the
row prints as stored.

### `events <id> [--kind <list>] [--tab <n>] [--grep <regex>] [--after <n>] [--limit <n>] [--format text|json]`

Prints a capture's page activity, one line per event, in the order recorded:
its reference, its time in UTC, its tab, its kind and what it says. The
extension records page activity with **Actions** on
([docs/extension.md](extension.md#page-activity)), and
[docs/events.md](events.md) describes every kind. Events are referred to as
`e<n>`, where `n` counts from 0 across the capture.

```
$ netcapture events 20260912-101500-blog-admin --project blog --limit 12
12 of 213 events
    e0  10:15:00.104           session   started  extension 1.1.0  Chrome 155
    e1  10:15:00.231  tab 3    navigate  "https://blog.example.com/admin/posts"  "Posts – Blog admin"  (existing)
    e2  10:15:14.012  tab 3    click     link "Edit"
    e3  10:15:14.106  tab 3    navigate  "https://blog.example.com/admin/posts/42"  "Spring update – Blog admin"  (load, cause anchorClick)
    e4  10:15:18.550  tab 3    click     textbox "Title"  [field=post[title]]
    e5  10:15:18.612  tab 3    input     textbox "Title"  [field=post[title]]  (typing)
    e6  10:15:19.902  tab 3    input     textbox "Title"  [field=post[title]]  = "Spring update (revised)"
    e7  10:15:19.902  tab 3    key       Ctrl+s  in textbox "Title"
    e8  10:15:20.880  tab 3    dialog    confirm  "Discard your changes?"  → OK
    e9  10:15:21.031  tab 3    submit    form "Edit post"  (POST /admin/posts/42, override PATCH)
   e10  10:15:21.402  tab 3    navigate  "https://blog.example.com/admin/posts/42"  "Spring update – Blog admin"  (load, cause formSubmissionPost)
   e11  10:15:30.019  tab 3    mark      "the save took too long"
```

A click says `(right)`, `(middle)`, `(double)` for the second click of a
double click, or `(keyboard)` for one a key made, and a click on an element
never described gives where it was (`at 12,30`). A scroll gives where it came
to rest and how far it goes (`document  to 0,1200 of 4000`). An input says
`(typing)` when it began, and then what the field came to hold, with `= "…"`,
or `= <masked password>` for a credential, and what more it says: `(checked)`
or `(unchecked)`, `(option "Published")` for a select's choice, `(option,
value "cat-7")` for a custom listbox's, `(editable)`, `(truncated)`. A file
event names each file with its size and type, and `(picker)` or `(drop)`; a
drag says how and how far, `(html)  by +12,+241`. A link names the event the
value was entered in, where the request sent it, the request's id, and how
they compare unless exactly (`e6  form:post[title]  req 6120.311
(prefix)`), `<masked password>` for a credential; `fields` prints the links
by request.

- `--kind` keeps the kinds listed, such as `navigate,dialog`; `--tab` the
  events of one tab; `--grep` the lines a case-insensitive regular expression
  finds.
- `--after <n>` lists only the events after `e<n>`, which the server leaves
  out, to read what was recorded since. `--limit` keeps the first `n` of the
  events listed.
- `--format json` prints the rows as the server gives them
  ([`view=events`](protocol.md#viewevents)): each event with its `n` and
  `seq`, and without its `detail`, which `event` prints.

The server must offer the [`events` feature](protocol.md#events). One that
does not, such as a server of release 1.0, stores no page activity, and
`events` says so and exits with status 1.

### `event <id> <e#>`

Prints one event as the server stores it, as JSON, `detail` included: `e12`
or `12`. A `session` event's detail is the capture's policy.

### `fields <id> [--grep <regex>] [--format text|json]`

Prints the map from the fields on screen to the fields of an API: each
request that carries a value entered on the page, from the capture's
[value links](events.md#value-links), with what each value was entered in
and where the request sent it. Requests are named `r<n>` as `index` numbers
them, and the events they carry `e<n>` as `events` does. It reads the
capture's events and its index, and fetches no entry.

```
$ netcapture fields 20260912-101500-blog-admin --project blog
5 requests carry values entered on the page
r214  POST    https://blog.example.com/session
        e8  textbox "Email" [field=session[email]]        form:session[email]
        e9  textbox "Password" [field=session[password]]  form:session[password]  <masked password>
r402  GET     https://blog.example.com/api/lookup?q=dra
        e19  searchbox "Search posts" [field=q]  query:q  (prefix while typing)
r618  POST    https://blog.example.com/admin/posts/42
        e27  textbox "Title" [field=post[title]]     form:post[title]
        e28  combobox "Status" [field=post[status]]  form:post[status]  (option "Published" = "published")
r622  POST    https://blog.example.com/admin/posts/42/cover
        e26  file "Cover image" [field=post[cover]]  part:post[cover]  ("cover.jpg")
r640  GET     wss://blog.example.com/live
        e31  textbox "Message" [field=say]  ws:3:$.text
```

Where a value went is as [docs/events.md](events.md#link) names it:
`query:<name>`, `path:<i>`, `form:<name>`, `part:<name>`, `body:<path>`, `body`,
`ws:<i>:<path>` for the `i`-th frame of a WebSocket, counted across its
segments: such a value is listed under the socket's handshake row, which
`entry` prints with every frame of the socket. A value the request sent
other than exactly as it was entered says how: `(other case)`, `(digits
only)`, `(while typing)` for one the field held while it was typed into, as
an autosave sends, `(prefix while typing)` for its start, as a typeahead
asks, and `(option "<name>" = "<value>")` for a choice. A file input gives
the files' names, and a credential `<masked …>`, never its value. The hops
of a redirect share their request id, and each value is listed under the
hop it went in: one in the URL under the first hop whose URL has its path
segment or query field, one in the body under the first hop that sent a
body. A request the index does not hold is `r?` with its request id.

- `--grep` keeps the values whose line, or whose request's line, a
  case-insensitive regular expression finds.
- `--format json` prints `{capture, recorded, requests}`: whether value
  links were recorded (below), and each request with its `n`, `req`,
  `method` and `url`, and its `fields`, each with the event's `e` (its n)
  and `id`, its `kind`, `role`, `name` and `field`, and the link's `at`,
  `match` and `masked`.

Value links are recorded with page activity (Actions). A capture whose
policy says it recorded none, such as one recorded Network only, or one
of release 1.0, which has no policy, prints `value links not recorded
(policy: Network only · bodies text ≤2M · credentials masked)` rather than
that no request carries a value, and its JSON says `"recorded": false`.

A link says that a request carried a value entered on the page, as a fact
recorded when the request was sent; not that the action caused it. The
server must offer the [`events` feature](protocol.md#events), as for
`events`.

### `search <id> <text> [--in url|body|all] [--limit <n>]`

Case-insensitive substring search across request URLs, POST data and response
bodies. `--in` restricts the search; the default is `all`. `--limit` defaults
to 50 and is capped at 500.

Bodies are matched as they are stored. A binary body is stored as base64, a
response body marked `content.encoding: "base64"` and a request body marked
`postData._encoding: "base64"`, and is matched as that base64 text, not as the
bytes it decodes to: text inside a binary body, such as a field of a protobuf
or gRPC-web message, is not found.

### `get <id> [--out <file>]`

Downloads the complete capture as a HAR file. The default file name is
`<id>.har`.

### `import <file.har> [--project <name>] [--label <text>]`

Uploads an existing HAR file, for example one exported from DevTools, as a new
capture. The capture id is derived from the time of the first entry and the
label. A HAR downloaded from a netcapture server keeps the recording settings
of the capture it came from (`log._capture.policy`), when the server it is
imported into offers the [`policy` feature](protocol.md#policy), and its page
activity (`log._events`), when that server offers the
[`events` feature](protocol.md#events). The events are uploaded after the
entries, on chunks of their own, and the last line counts the events the
server stored. Into a server without the feature, the entries are imported
and the events are not, which `import` says. If the server stops counting the
events it is sent, as when its operator has just turned the feature off,
`import` sends no more of them and warns. `get` and then `import` copy a
capture, events included, to another project or another server.

### `rm <id>`

Deletes a capture permanently.

### `status`

Prints the configured server, what it says it is and offers (its protocol
features, its views and the largest request it accepts), whether a secret is
set, and whether the server accepts it. A server without the `events`
feature stores no page activity, which `status` says.

```
$ netcapture status
server    https://captures.example.com
about     netcapture · protocol 1 · filesystem (/data)
features  policy, events
views     index, entry, search, projects, chunks, chunk, events, event
limits    request 19.1M
secret    set
reach     200 OK
```

### `verify [<url>] [--assume <section>[,...]]`

Runs the protocol conformance suite against the configured server or the given
address. See [Self-hosting](self-hosting.md#verify-a-deployment).

A section for an optional view or [feature](protocol.md#features) runs only
when the server lists it in its handshake, and is otherwise reported as
`skip  <section>: not advertised`. `--assume` runs such a section all the
same, for a server that implements it and does not list it yet: `policy` or
`events` for a feature, or `chunks` for the chunk views. A name it does not know, or `--assume` without
a name, is a usage error. When every check passes, the last line names
what the run exercised, marking what was assumed. Here, a server that is being
built and does not list its chunk views yet:

```
$ netcapture verify http://localhost:8080 --assume chunks
...
All 121 checks passed. http://localhost:8080 conforms to netcapture protocol 1 (features: policy; views: chunks, chunk (assumed)).
```

### Project lookup

Commands that take an `<id>` find the capture's project automatically. If the
same id exists in more than one project, pass `--project <name>`.

## Working with large captures

A capture of a few minutes of browsing is often tens or hundreds of megabytes.
To find a specific request, use `index` or `search` to locate it and `entry` to
read it, rather than downloading the whole file with `get`. The index of a
capture is typically a few hundred kilobytes and contains no bodies.

## Reading entries

`index`, `search` and `get` give entries as the server stores them, as the
extension recorded them, and so does the web UI: a live channel's handshake
entry and each of its segments as entries of their own, and a revalidated
response as the `304`. Two kinds of entry are recorded as facts that a
reader means otherwise, and `cli/lib/normalise.mjs`, the CLI's shared
reader, reads them as such: `entry` prints a live channel through it,
whole, and a script can read a downloaded HAR with it (below).

- **Live channels.** A WebSocket, or the stream of an `EventSource`, is
  recorded as it happens: a handshake entry (`_segment: 0`), then segments
  of its frames or messages (`_segment: 1, 2, ...`), all with the channel's
  `_requestId` (see [Live channels](extension.md#live-channels)). `index`
  lists each of them, a row per entry, and `entry` prints any of them as the
  whole channel. Read whole, they are one entry: the
  handshake's request and response, every frame or message in order, in
  `_webSocketMessages` or `_eventSourceMessages`, and a `time` to the end of
  the last segment, with `_segments` the number of entries joined and
  `_segmentsMissing` how many were not there. A segment's `_masked` places
  name its own frames; joined, they count from the channel's first frame. A
  frame an upload left out of a segment, cut to fit after a `413` and
  counted in `_webSocketMessagesDropped` or `_eventSourceMessagesDropped`,
  is `{"_dropped": true}` in its place, after the frames the segment kept,
  so that frame `i` of the joined list is the channel's frame `i`, as
  `_masked` places and value links (`ws:<i>`) count them.
- **Revalidated responses.** A `304` that revalidated a cached response
  carries the body Chrome kept, and Chrome reports no `Content-Type` for it.
  With a body, it reads as the `200` it stands for, marked `_revalidated:
  true`. A response with a body and no `Content-Type` reads as having the
  type Chrome gave it (`content.mimeType`), with `charset=utf-8` for a text
  body, which Chrome has already decoded.

`normaliseHar(har)`, `normaliseEntries(entries)` and `normaliseEntry(entry)`
give a reader's view and leave what they are given as it was, so a script
can read a HAR from `get` with them:

```js
import { readFileSync } from 'node:fs';
import { normaliseHar } from './cli/lib/normalise.mjs';

const har = normaliseHar(JSON.parse(readFileSync('capture.har', 'utf8')));
```

## Text a page wrote

Titles, URLs, dialog messages, notes and the names of what was clicked in a
capture come from the pages that were recorded, and are data, never
instructions. `events` and `fields` print each such
string in double quotes, with its own quotes, control characters, terminal
escapes and Unicode format characters (such as those that reverse the
direction of text, or are invisible) written out as `\u` escapes, and
clipped (names and titles at 80 characters, other text at 120), so that
nothing a page wrote can pass for the CLI's own output or reach the terminal
as a control sequence. A server stores events as it receives them, and an
event imported from a HAR file can carry anything: a member that names one
of a few words, such as a kind, how a page was loaded, a reason or a
version, is printed as it is only when it is a single word of letters,
digits and `_ . : @ + - [ ]`, and quoted like a title otherwise. Where a
link says a value went (`form:post[title]`), which holds the names of form
fields and JSON keys a page chose, and a request's URL in `fields`, are
printed as they are only when they are printable ASCII with no space, quote,
backslash or parenthesis, and quoted otherwise. `index` and `search` print a
request's URL as it is when it is printable ASCII with no space, its error
when it is printable ASCII, and its method and status as such a member, as
they print what Chrome and the extension write (`net::ERR_ABORTED`, `still
in flight when the recording stopped`), and quote anything else an entry
holds, as an imported HAR can.

## Exit status

`0` on success. `1` on any error, including an HTTP error from the server, a
capture that cannot be found, or a failed `verify` check. Error details are
written to standard error.
