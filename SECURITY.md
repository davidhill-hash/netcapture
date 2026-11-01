# Security

## Security model

netcapture stores browser traffic, including the session cookies and
authorization headers of recorded requests. Anyone who can read a capture can
usually act as the recorded user until those sessions expire.

- **Single shared secret.** `NETCAPTURE_SECRET` grants read, write and delete
  access to every capture on a server. There are no user accounts, and projects
  do not restrict access. Do not share a server between people who should not
  see each other's captures.
- **Closed by default.** When no secret is configured, the server rejects every
  authenticated request.
- **Constant-time comparison.** The secret is compared using fixed-length
  digests so that response timing reveals neither its length nor its content.
- **Transport.** The secret is sent only in a request header. The server does
  not accept it in the query string, so it does not appear in URLs, access logs
  or browser history.
- **Web UI.** The web UI is a static page that contains no data. It
  keeps the secret in `sessionStorage` for the lifetime of the tab and sends it
  only in a request header. What it shows of a capture came from the pages
  that were recorded, and is inserted as text, never as markup. Every
  response of the application carries a Content-Security-Policy,
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`: a
  page runs only the scripts rendered with its response's nonce, loads and
  connects only to its own server, and cannot be framed by another site,
  and any other response, the API's included, runs, loads and frames
  nothing.
- **Storage.** Captures are written to Vercel Blob with private access and
  cannot be fetched by URL. With filesystem storage, restrict access to `NETCAPTURE_DIR` to the server's user.
- **No default server.** The extension and CLI send data only to a server that
  has been configured explicitly.
- **The secret stays out of captures.** The extension does not record the
  server it uploads to: a tab showing the server is not attached, and nothing
  on the server's origin is recorded from any other tab. Elsewhere it
  replaces the value of the `x-netcapture-secret` header with `[redacted]` in
  every request and response it records, whatever its redaction setting says.
  A page that talks to a netcapture server, such as the server's own web UI,
  sends the secret in that header. See
  [What is never recorded](docs/extension.md#what-is-never-recorded).
- **Credential masking.** By default the extension replaces the credentials a
  person types (passwords, one-time codes, card numbers and security codes,
  PINs, security answers, seed phrases) with `[masked:<reason>]` in request
  URLs, headers and bodies, and in the WebSocket frames pages send, before
  anything is stored or uploaded. See
  [Credential masking](docs/extension.md#credential-masking). A page's
  title is masked by the same rules, as if it were a URL: the credentials
  of a query string in it, such as `?otp=123456`, whatever comes before
  it, and nothing else. A page with no title of its own, which Chrome
  titles with its URL as it shows URLs (`localhost:3000/verify?otp=…`), is
  titled with its URL, masked. With
  **Actions** on, the URLs and titles of page activity are masked the same
  way, and a prompt's answer when the prompt asks for a credential.
- **The page agent.** With **Actions** or **Outlines** on, the extension
  loads a content script into every frame while the capture records, the
  netcapture server's pages excepted, in an isolated world that page scripts
  cannot reach. It is dormant until the extension arms it, which it does
  only in the tabs recorded whose page is on the sites chosen at Start.
  Dormant, a page's top frame listens only for the extension. A frame inside
  a page, in every tab and on every site, also listens for a first click,
  key press or focus: on it, it describes that first action, with the text
  of what it was on, keeps it in memory, and sends the extension the frame's
  URL, its place among the page's frames and its parent's origin, to ask
  whether to arm; what it keeps is dropped when the extension says no.
  Armed, it records clicks, form submits, named keys, scrolls, files picked
  or dropped (their names, sizes and types) and drags, with the text a page
  shows on the element acted on, and what is typed or chosen in a field, as
  the value it came to hold. It never records a key that types a character,
  mouse movement, the clipboard, or a file's path or contents; in a field
  that holds a credential, only Enter and Tab, and with Mask credentials on,
  that field's value as `{"masked": "<reason>"}`. It hands the service
  worker the values of the credential fields being edited, which the worker
  keeps in memory only, to mask the requests that send them. To record which
  request sent which value entered on the page (value links), the worker
  compares what was committed with what the tab's requests and WebSocket
  frames send, as they were sent, before masking: it keeps what was
  committed for 30 minutes at most and what requests sent for a minute at
  most, whether the tab is still in use or not, credentials among them, in
  memory only, and a link holds no value. With **Outlines** on, it also
  records what a frame shows, as outlines: the text of its main content,
  forms, dialogs and status messages, the names of its controls, and what
  each holds, a credential's value as `{"masked": "<reason>"}`, which the
  worker masks again with the values typed into credential fields. With
  Outlines on and Actions off, it records no action, and of what is typed
  hands the worker only the values of credential fields, for that masking
  and the requests'. **Never describe elements matching** keeps chosen parts
  of a page out of its descriptions and its outlines. Chrome lets an
  extension's content scripts read its local storage, where the ingest
  secret is, unless told otherwise, so every service worker start closes it
  to them, and the agent is not run on a Chrome that cannot do that: a page
  that took over its renderer cannot read the secret through the agent. See
  [The page agent](docs/extension.md#the-page-agent).
- **Snapshots and screenshots.** With **Page snapshots** on, the agent also
  serializes the pages recorded, and the frames inside them, as HTML with
  every script, handler, `javascript:` URL, `<base>` and `<meta
  http-equiv>` removed, links and forms moved out of `href` and `action`,
  and a credential field's value as bullets with Mask credentials on, and
  the service worker masks a value typed into a credential field where the
  page's text, or an attribute that holds words, shows it as a word of its
  own, never in the markup; it asks each frame for it through
  `chrome.scripting`, never through the page. With **Screenshots** on, it keeps images of the active
  tab, which are never masked. Both are stored as blobs on a server with
  the blobs feature. The extension never renders a snapshot's HTML. The web
  UI shows one only in the [snapshot viewer](#the-snapshot-viewer), saves
  each as a ZIP, and `netcapture snapshot` writes one as a folder whose
  every document carries a Content-Security-Policy that lets nothing load
  from the network or run.
  See [Snapshots and screenshots](docs/extension.md#snapshots-and-screenshots).
- **Browser messages and storage.** With **Console** set to **Browser
  messages**, the extension records the warnings and errors the browser
  itself logs in the pages recorded, through the debugger's Log domain;
  never what a page's scripts log or throw, which the debugger reports
  only through its Runtime domain, which pages can detect and the
  extension never enables. With **Storage** on, the agent also reads the
  pages' `localStorage` and `sessionStorage`, about once a second, and the
  schemas of their IndexedDB databases, from its isolated world, hooking
  nothing in the page: a database's stores, indexes and record counts,
  never its records, and nothing of Cache Storage or service workers.
  Before it hands what it read to the service worker over its port, in
  memory only, the agent masks by every value a credential field of its
  document held, as typed, for as long as the document lives, one already
  in a field at Start or filled in by a password manager among them: a
  stored value that is one, however short, whole, as it is, URI-encoded,
  JSON-escaped or as `JSON.stringify()` writes it, quotes and all, and one
  of 4 characters or more wherever the masker finds it in a request body,
  URI-encoded, in a form's or a query's field, in JSON with its escapes, or
  in XML, and in what a stored JSON string holds; and whole, a stored value
  that still holds one of 6 characters or more as typed where the masker
  reads it nowhere, as XML inside JSON. The worker masks the rest before
  anything is stored, once the agents have handed over the values typed
  before, a log message's text and URL, and a storage key, as
  free text, and a storage value whole by its key, as a card number or as
  any state a credential field of another frame held in the last minute,
  else leaf by leaf as a request body; it keeps a fingerprint of each
  stored value, never the value, and records a value over 8 KB by its
  length and digest only, unless the capture stores its bodies as blobs. Each request's cookies gain their attributes, and those
  Chrome withheld are listed without their values. See
  [Browser messages and storage](docs/extension.md#browser-messages-and-storage).

## The snapshot viewer

The application's web UI shows a recorded page in a frame (the reference
server has no viewer). What a snapshot holds was written by a page, which may
be hostile, and the page around the frame holds the secret. What keeps them
apart:

- **An opaque origin.** The frame's `<iframe>` has an empty `sandbox`, and
  every response the `/view` route writes has a `Content-Security-Policy` that
  starts with `sandbox`, so that the same holds for a viewer's URL opened in a
  tab of its own. The document has no origin to share: it runs no script and
  no handler, and cannot reach the page, its `sessionStorage`, where the
  secret is, or this server's API with anything of the page's. netcapture
  uses no cookies. Next.js answers some requests itself, before the route, and
  those carry no policy and hold nothing of a snapshot: a redirect of a path
  with `//` or a last `/`, a method other than `GET`, and a `500` for a path
  it cannot decode.
- **Nothing to load but its own.** `default-src 'none'`, with images, styles,
  fonts, media and frames allowed from the token's own paths and nowhere
  else, `form-action 'none'`, `base-uri 'none'`, and no Referer. Nothing a
  snapshot names can reach another site, or another token's paths.
- **Links that go nowhere.** No policy stops a click, so the serializer moves
  every `href` and `action` out of the document and removes `<meta
  http-equiv>`, and the viewer renames any it finds in a snapshot from
  a client that wrote its own. Everything else it serves is an attachment,
  which what loads it takes no notice of: an SVG is a document too, and
  opened by itself it is saved, not shown with its links.
- **A token for one snapshot.** The frame's URL holds a token that reads one
  snapshot event's documents, its parts, and the stylesheets, images, fonts
  and media of its resource map, for 15 minutes, read-only, and nothing else:
  no API body, document or script its map names, and no other event's blobs.
  It is an HMAC under a key derived from the secret, so that it holds nothing
  of the secret, and a new secret revokes every token.

**A token is a credential for that one snapshot**, which is as sensitive as
the page it shows: anyone who has the URL can read it until it expires, and,
since a sandboxed document's fonts load from an opaque origin, every
response allows any origin to read it. A token cannot be revoked by itself:
rotate the secret to revoke them all. Deleting a capture ends the tokens for
its snapshots, at once on the server instance that deleted it; another
instance can serve what it read of that snapshot for up to a minute more, and
a browser keeps what it loaded for as long as the token lasts. Set
`NETCAPTURE_VIEW_ORIGIN` to serve
the viewer from a second hostname, as defence in depth; the extension records
nothing there, as it records nothing on the server's own origin.

## What credential masking does not cover

Masking is data minimisation, not a security boundary. A capture is still a
credential, and is to be handled as one. These are recorded whatever the
setting says:

- **Response bodies.** A page that shows a password or a one-time code back,
  a confirmation page, or a page that reveals an API key keeps it. With
  **Actions** on, the one exception is a value typed into a credential
  field that a JSON, urlencoded or XML response gives back whole as one of
  its values, as an API that echoes what it was sent does.
- **Machine-issued credentials**: cookies, bearer, access, refresh and id
  tokens, client secrets, API keys, CSRF tokens, and OAuth `code` and `state`,
  in headers, URLs and bodies alike. **Redact cookies and auth headers**
  replaces them in headers only, and in the cookies of entries.
- **What a page stores**, with **Storage** on: sign-in tokens and refresh
  tokens kept in `localStorage`, a cached profile, an address, anything a
  page keeps under a name that is not a credential's. Storage routinely
  holds such tokens: a capture recorded with Storage on is as sensitive as
  one with cookies, and the popup says so beside the switch. `netcapture
  export --format wacz` leaves storage, schema and log events out unless
  asked (`--events all`).
- **Browser messages**, with **Console** on, but for the URLs and
  credentials in them: a message that quotes a page's text keeps it.
- **WebSocket frames received** from the server, binary frames, and the
  messages of server-sent events (`EventSource`), which a server sends.
- **Secrets under other names.** Values are recognised by the name they are
  sent under, and card numbers by their digits: a password sent as `p`, or in
  a URL's path or fragment, is recorded. With **Actions** on, a value typed
  into a field recognised as a credential is masked wherever a request sends
  it, whatever the name, but only whole, only as typed or committed (not
  what a field held while it was typed), only for 60 seconds after its last
  edit or 30 minutes after its commit, and never when it is shorter than 4
  characters, as a three-digit security code is. Inside text that reads as
  no format it must be at least 6 characters. Nor is a typed value that a
  page encodes in a way the masker does not read, such as base64 or
  URL-encoded twice, in a request or, with **Storage** on, in what it
  stores.
- **Binary request bodies**, other than the text fields of a multipart form
  and its file parts of a type of text, such as a Blob of JSON, and a body
  of a text type in a legacy charset, such as ISO-8859-1, which are read
  byte by byte. A body in UTF-16, or compressed, is not read: with
  **Actions** on, one that holds the bytes of a typed credential is left
  out whole.
- **Page titles**, outside a query string: a title such as "Your code is
  123456" is kept as it is, as a capture's page title and, with **Actions**
  on, in page activity.
- **Page text in page activity**, with **Actions** on: dialog messages, the
  notes added with Mark, a prompt's answer
  when the prompt does not say it asks for a credential, and the names,
  labels and table rows in the descriptions of what was clicked, such as a
  button labelled with an account number. With **Outlines** on, the text a
  page shows in its main content, forms, dialogs and status messages, the
  names of its controls and the first rows of its tables, such as an
  account balance or an address, but for a typed credential it repeats.
- **What is typed into other fields**, with **Actions** or **Outlines** on:
  the value of any field that is not recognised as a credential is recorded
  as typed, an account number, an address or a message among them, and so
  are the names of files picked or dropped. A field is recognised by its
  type, its `autocomplete`, the words of its name, id or label, split boxes,
  and a card number typed into it
  ([docs/events.md](docs/events.md#what-is-masked)); one a page gives none
  of these is not.
- **Screenshots**, and in snapshots the page's text, its canvases (as a
  signature drawn on one) and every field that is not recognised as a
  credential, as for outlines. A snapshot is as sensitive as the page it
  shows.
- **Captures made with masking off**, and with versions before it (1.0.x).

## Recommendations

- Serve over HTTPS.
- Generate the secret randomly (`openssl rand -hex 24`), store it in your
  platform's secret manager, and rotate it if it may have been exposed.
- Rotate the secret if you recorded with extension 1.0.0 while a recorded tab
  had a netcapture server's web UI open. That version recorded the page and
  its `x-netcapture-secret` header as it was sent, and **Redact cookies and
  auth headers** did not cover it.
- Leave `NETCAPTURE_REVEAL_PASSWORD` unset unless you need it, and use a strong
  value if you do.
- Delete captures when they are no longer needed. On a server that offers
  the `blobs` feature, which is off unless its operator lists it, a body
  stored as a blob is kept once for the whole project, under `blobs/` beside
  the captures, and outlives the deletion of every capture that refers to
  it, until a sweep removes it: run `netcapture gc --project <name>` once
  captures are deleted, since nothing sweeps on its own. The grace counts
  from a blob's upload, so a blob uploaded more than a day ago is removed
  as soon as no capture refers to it, one that a recording to the project
  is about to refer to again included. `--grace 0`
  removes what no capture refers to at once, however new, a blob a
  recording to the project has just uploaded and not yet referred to
  included, which that recording then lacks: use it when nothing is
  recording to the project. Captures and `blobs/` both hold credentials.
- Leave **Mask credentials** on. Turn it off only to record a login that has
  to be replayed, with test credentials.
- Enable **Redact cookies and auth headers** in the extension when recorded
  requests do not need to be replayed.
- Do not attach captures or WACZ files to public issue trackers or paste
  their contents into third-party services.
- Treat what the reports write as captures are treated. Their cache
  (`$XDG_CACHE_HOME/netcapture`, `~/.cache/netcapture` by default, created
  readable by its user only), `endpoints --format json` and OpenAPI exports
  hold facts of captures: paths, the names of fields, headers and cookies,
  and, but in an OpenAPI export without `--examples masked`, a few examples
  of values and the values of a field that has few (an enum), masked as
  credentials, tokens and card numbers
  ([docs/export.md](docs/export.md#digests)), never a cookie's or an
  `Authorization` header's value. Other values, such as an email address
  or an id, are kept as examples, and as an enum when they repeat, as one
  user's do. `netcapture cache --clear all` removes the cache.
- Treat a WACZ file as you would the capture it was exported from. By
  default `netcapture export --format wacz` leaves out cookies, the
  authorization headers and the other secret headers, masks requests again,
  leaves what was typed out of the events of a capture recorded with
  masking off, and leaves out storage and log events, but masks no token a
  server issued: its requests, responses and URLs may hold session,
  refresh and CSRF tokens, client secrets and API keys
  ([docs/export.md](docs/export.md#secrets)); one written with `--secrets
  keep` or `--events all` holds credentials, and says so. Its DOM
  snapshots are masked as they were recorded, and left out with the
  default `--secrets strip` of a capture recorded with masking off; its
  thumbnails are screenshots, which are never masked, and show what each
  page's tab showed. Open it in
  ReplayWeb.page, whose website reads a file in the browser and sends it
  nowhere, or in its desktop app, never on a site that would receive it.
- Treat a rebuild bundle (`netcapture export --format bundle`) as you would
  the captures it was made from: it holds their snapshots, screenshots,
  outlines, scripts, stylesheets and assets, and the reports' facts. With
  the default `--secrets strip` it leaves out the outlines and snapshots of
  captures recorded with masking off, never the screenshots.

## Notes for implementers of other servers

**Names made only of dots.** The protocol's name pattern,
`^[A-Za-z0-9._-]{1,120}$`, admits `.`, `..` and `...`. A server that uses
names as path segments or object keys and relies on that pattern alone lets a
request read, write and delete outside the capture it names. On the reference
server and the application of version 1.0.0, both with filesystem storage,
`DELETE /api/captures?project=..&id=captures` removed every project's
captures, and the data directory with them when it held nothing else. The
request needs the secret, which also grants deleting captures one by one, but
a single mistyped command was enough. Check that your server:

- rejects a `project` or `captureId` made only of dots with `400` on every
  route, including a listing's `project` and `before` (see
  [Names](docs/protocol.md#names), a clarification of protocol version 1);
- checks each storage path or key where it is built: on a filesystem, that it
  resolves inside the capture's own directory; in an object store, that it has
  no `.` or `..` segment, since the store's API resolves those in the URL it
  puts the key in. This includes keys returned by a listing;
- with the `blobs` feature, where a project's name and a blob's digest become
  a path, checks the digest's form, `sha256:` and 64 lowercase hex digits,
  before it is used, and holds the path inside that project's own blobs, as
  inside a capture's directory. Blobs are a root of their own: a path that
  leads from there into the captures, or out of the data directory, is
  refused;
- with the `blobs` feature, serves `view=blob` as
  `application/octet-stream`, as an attachment, with `nosniff` and a policy
  with `sandbox` (see [`view=blob`](docs/protocol.md#viewblob)): a blob is
  what a recorded page sent, its HTML and scripts among them, and a browser
  must never run it as a page of your server's origin, where it could read
  what the web UI keeps.

`netcapture verify <url>` checks the first point under **v1 clarifications**,
and under **blobs**, for a server with that feature, that a `have` with such
a project or `captureId` is refused. Those checks are safe to run against a
server that still accepts such names: the suite sends a read first, sends a
`start` with such a name only once a `finish` with the same names, which
writes nothing for a capture that does not exist, was refused, never sends a
delete that could reach stored data, and sends such names to no blob op but
`have`, which only looks a blob up.

**The secret in a web UI.** Send the secret only in the
`x-netcapture-secret` header, from a page on the server's own origin, as the
[protocol](docs/protocol.md#web-ui-optional) requires. The extension leaves
out everything on the origin of the server it uploads to, and on the
`viewOrigin` its handshake names, and redacts that
header wherever else it is sent. A secret sent any other way, such as in a
URL, in a body or under another header name, from a page on another origin,
is recorded with the rest of that page's traffic.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub's
[security advisory form](https://github.com/davidhill-hash/netcapture/security/advisories/new).
Do not open a public issue. Include the affected version, a description of the
issue and steps to reproduce it. You can expect an initial response within seven
days.
