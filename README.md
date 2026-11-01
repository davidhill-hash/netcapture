# netcapture

[![CI](https://github.com/davidhill-hash/netcapture/actions/workflows/ci.yml/badge.svg)](https://github.com/davidhill-hash/netcapture/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

netcapture records all network traffic from a Chrome browser and stores it on a
server you run. Captures are standard HAR 1.2 files, organised by project, and
can be browsed in a web UI, queried from a CLI, or fetched over an HTTP API.

It consists of three parts:

- A **Chrome extension** that records every tab, iframe and worker through the
  DevTools protocol, across navigations, and uploads continuously while
  recording.
- A **server** that stores captures and serves them. It runs on Vercel, in
  Docker, or as a plain Node.js process.
- A **CLI** for listing, searching and downloading captures, for reports
  across a project's captures: its endpoints and live channels, its API as
  OpenAPI, its screens and their coverage, and for exporting a capture as a
  WACZ file to replay offline.

## Features

- Records the whole browser, not a single tab. Popups, iframes, service
  workers, WebSocket frames and server-sent events are included, recorded as
  they happen.
- A capture spans navigations and reloads. It runs from Start to Stop.
- Request and response headers are the values sent on the wire, including
  cookies. Response bodies and POST data are included.
- Passwords, one-time codes, card numbers and PINs typed into pages are masked
  in request URLs, headers and bodies before anything is stored, and with
  **Actions** on, also on screen, and wherever a request sends what was typed
  into such a field, whatever its name. This is on by default and can be
  turned off.
- With **Actions** on, a capture also records page activity on the sites
  chosen at Start: navigations with their titles and causes, tabs, dialogs
  and marks added from the popup, from the same debugger connection, and the
  clicks, form submits, keys, typed values, choices, files and drags a person
  makes, and scrolls, a page's own among them, each with what it was on, from
  a script the extension runs in the page out of the page's reach. What is
  typed is recorded as the value a field came to hold, never as keystrokes.
  Events name the tab, frame, page and document request they belong with
  ([docs/events.md](docs/events.md)), and value links which request sent a
  value entered on the page, and where: `netcapture fields` prints the map
  from the fields on screen to the fields of the API, and `netcapture
  timeline` the events and the requests in time, each request under the
  action it started after. Off by default.
- With **Outlines** on, a capture also records what the page showed, as
  outlines: its landmarks, headings, forms, the controls it shows with what
  each holds, its dialogs and status messages, and the first rows and items
  of its tables and lists, each time the page settles after it loads, an
  action, a route change, and at Stop, a credential's value masked.
  `netcapture outline` prints the page as it was at any moment. The
  **Standard** preset is Actions and Outlines. Off by default.
- The **Full site** preset records a whole site, to study or rebuild it:
  every body of every type, and with Standard's streams **Page snapshots**
  (the page's HTML and styles after its scripts ran, scripts removed),
  **Screenshots**, the browser's own warnings and errors, and storage. It
  stores about 50–150 MB an hour, needs a server whose operator enables
  its `blobs` feature for the snapshots and screenshots, and is never
  chosen but by a person.
  `netcapture snapshot` writes a snapshot as a folder to open from disk, and
  the application's web UI shows one in a sandbox where it runs nothing.
- Captures upload in compressed chunks while recording. Entries are kept in the
  browser until the server acknowledges them, so a network failure does not
  lose data.
- Captures are grouped by project. The project is chosen, or created, in the
  extension before recording starts.
- Large captures can be inspected without downloading them: the server provides
  a per-request index, single-entry retrieval and full-text search.
- `netcapture endpoints` reports a project's endpoints across all of its
  captures, its paths templated (`/api/orders/{orderId}`), with their
  parameters, the shapes of their bodies, and where each value they were
  sent came from (the order list, the order just placed, the page's CSRF
  token); `netcapture channels` its WebSockets and event streams by message;
  and `netcapture export --format openapi` one origin as an OpenAPI 3.1
  document. `netcapture screens` lists the pages a person saw, a
  single-page app's routes included, with their forms, links and buttons
  and what each called, and `netcapture coverage` what they offered and no
  capture did: links never followed, forms never sent, buttons never
  clicked. Computed by the CLI, with a local cache, from any server.
- `netcapture export <id> --format wacz` writes a capture as a WACZ 1.1.1
  file, which ReplayWeb.page opens offline to click through its pages as
  they were recorded, with its WebSockets' frames, its DOM snapshots, each
  page's text and a thumbnail, and cookies and authorization headers left
  out by default. Written by the CLI, with no dependency, from any server.
  `netcapture export --format bundle` writes a project's rebuild bundle:
  a folder a screen with its snapshot, screenshot, outline and endpoints,
  the OpenAPI documents, the channels, coverage, and the scripts,
  stylesheets and assets its captures stored.
- One shared secret protects the API. The server rejects every authenticated
  request when no secret is configured.

## Quick start

### 1. Deploy the server

**Vercel**

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fdavidhill-hash%2Fnetcapture&project-name=netcapture&repository-name=netcapture&env=NETCAPTURE_SECRET&envDescription=Shared%20secret%20for%20the%20extension%20and%20CLI.%20Generate%20one%20with%3A%20openssl%20rand%20-hex%2024&envLink=https%3A%2F%2Fgithub.com%2Fdavidhill-hash%2Fnetcapture%2Fblob%2Fmain%2Fdocs%2Fself-hosting.md%23configuration&stores=%5B%7B%22type%22%3A%22blob%22%2C%22access%22%3A%22private%22%7D%5D)

The button clones the repository, creates a private Vercel Blob store for
captures, and asks for `NETCAPTURE_SECRET`.

**Docker**

```bash
docker run -d --name netcapture \
  -p 3000:3000 \
  -v netcapture-data:/data \
  -e NETCAPTURE_SECRET="$(openssl rand -hex 24)" \
  ghcr.io/davidhill-hash/netcapture:latest
```

Captures are stored in the `/data` volume. A
[`docker-compose.yml`](docker-compose.yml) is included.

**Node.js**

```bash
git clone https://github.com/davidhill-hash/netcapture.git
cd netcapture
npm ci && npm run build
NETCAPTURE_SECRET="$(openssl rand -hex 24)" NETCAPTURE_DIR=./data npm start
```

See [Self-hosting](docs/self-hosting.md) for configuration, reverse proxies,
upgrades and backups.

### 2. Install the extension

1. Open the server's front page and click **Download the extension**. The
   download is preconfigured with the server address.
2. Unzip it.
3. Open `chrome://extensions`, enable **Developer mode**, click
   **Load unpacked** and select the unzipped folder.
4. Open the extension's **Settings** and enter the value of
   `NETCAPTURE_SECRET`.

### 3. Record

1. Click the netcapture toolbar button.
2. Choose a project, or select **New project** and enter a name.
3. Click **Start recording**, use the site, then click **Stop recording**.

### 4. Read captures

Open `/captures` on the server to browse by project. A capture recorded with
page activity opens on its **Timeline**: what was done on the page, and the
requests that started after each action, as `netcapture timeline` lists them,
with a panel for each event. **Requests** lists every request, a WebSocket or
event stream as one on a server with the `events` feature. Or use the CLI:

```bash
export NETCAPTURE_URL=https://netcapture.example.com
export NETCAPTURE_SECRET=...

netcapture projects
netcapture list --project acme-shop
netcapture index 20260909-164200-checkout
netcapture entry 20260909-164200-checkout 214
netcapture search 20260909-164200-checkout "order_id"
netcapture get 20260909-164200-checkout --out checkout.har
```

## Documentation

| | |
|---|---|
| [Self-hosting](docs/self-hosting.md) | Deployment options, configuration, reverse proxies, upgrades, backups |
| [Extension](docs/extension.md) | Installation, settings, projects, what is recorded, limitations |
| [CLI](docs/cli.md) | Installation, configuration and command reference |
| [Events](docs/events.md) | The page activity a capture records with Actions or Outlines on: every kind of event, and how events join to requests |
| [Reports and export](docs/export.md) | How the endpoint, channel, screen and coverage reports are computed, what they keep, the rules file, the inventory format, the OpenAPI export, and the WACZ export and what it can replay |
| [Protocol](docs/protocol.md) | HTTP API reference: endpoints, authentication, errors |
| [Architecture](docs/architecture.md) | How the parts fit together; adding a storage backend |
| [Implementing a server](docs/implementing-a-server.md) | Notes for writing a compatible server in another stack |

## Security

A capture contains the session cookies and authorization headers of every
recorded request. Treat captures, and the secret that protects them, as
credentials:

- Serve over HTTPS.
- Use a long random secret and keep it out of source control.
- Delete captures that are no longer needed (`netcapture rm <id>`).
- Enable **Redact cookies and auth headers** in the extension's settings when
  replaying requests is not required.

See [SECURITY.md](SECURITY.md) for the security model and how to report a
vulnerability.

## Development

```bash
npm ci
cp .env.example .env.local   # set NETCAPTURE_SECRET and NETCAPTURE_DIR
npm run dev

npm run typecheck
npm test
NETCAPTURE_SECRET=... npm run verify -- http://localhost:3000
```

`npm run verify` runs the protocol conformance suite against a running server.
See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
