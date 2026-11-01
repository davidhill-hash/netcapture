# Self-hosting

The netcapture server is a Next.js application. It stores captures either in a
directory on disk or in a Vercel Blob store, and needs one required setting: a
shared secret.

- [Requirements](#requirements)
- [Deploy on Vercel](#deploy-on-vercel)
- [Blobs on Vercel](#blobs-on-vercel)
- [Deploy with Docker](#deploy-with-docker)
- [Run with Node.js](#run-with-nodejs)
- [Configuration](#configuration)
- [Reverse proxies](#reverse-proxies)
- [Verify a deployment](#verify-a-deployment)
- [Upgrades](#upgrades)
- [Backups and retention](#backups-and-retention)
- [Reference server](#reference-server)

## Requirements

- Node.js 22 or later, or Docker.
- HTTPS for any deployment that is not on `localhost`. Captures contain
  credentials; see [SECURITY.md](../SECURITY.md).
- Storage sized for your usage. A few minutes of browsing typically produces
  10–200 MB per capture, depending on the body settings in the extension.

## Deploy on Vercel

Use the **Deploy with Vercel** button in the [README](../README.md#quick-start).
It clones the repository into your account, creates a private Blob store and
prompts for `NETCAPTURE_SECRET`.

To set it up manually:

1. Import the repository as a new Vercel project.
2. In **Storage**, create a Blob store with private access and connect it to the
   project. This sets `BLOB_READ_WRITE_TOKEN`.
3. In **Settings → Environment Variables**, add `NETCAPTURE_SECRET`.
4. Deploy.

Notes:

- Vercel rejects request bodies larger than 4.5 MB before they reach the
  application. The server therefore advertises a 4 MB chunk limit on Vercel. The
  extension sizes its uploads accordingly; no configuration is needed.
- The extension download is configured with the address the front page is
  requested from. Set `NETCAPTURE_PUBLIC_URL` to override it.
- The protocol's `blobs` feature is off unless you turn it on; see
  [Blobs on Vercel](#blobs-on-vercel).

## Blobs on Vercel

The [`blobs` feature](protocol.md#blobs) stores large content once per
project, under the digest of its bytes. It is for recording whole sites,
every body of every type and snapshots and screenshots of the pages. The
server stores blobs and the references to them, puts their content back
into downloads, and removes the blobs no capture refers to any more when
it is asked to sweep a project ([Backups and retention](#backups-and-retention)).
The extension stores every body of 64 KiB or more as a blob on a server
that offers them for a capture that keeps every body with no limit, as a
recording of a whole site does; any other capture, Network only among them,
keeps its bodies in its entries there as on any server, and costs what it
did before ([docs/extension.md](extension.md#bodies-stored-once)).
`netcapture import` stores every body of 64 KiB or more as a blob. The server, on any storage, offers blobs
only when you list them in `NETCAPTURE_FEATURES`, with the features it
offers by default, since a deployment that has offered them cannot be
rolled back to a release without them ([Upgrades](#upgrades)):

```
NETCAPTURE_FEATURES=policy,events,blobs
```

On Vercel Blob storage they are to stay off unless listed, whatever clients
come to do. They multiply the storage operations a recording costs about
tenfold, and on a Vercel Hobby plan, a store that goes over its monthly
allowance is locked, for every capture in it, for 30 days, so one person
recording a whole site could lock everyone out. Reports and sweeps cost
operations too. `gc --dry-run` lists the project once, an advanced operation
for every 1,000 of its objects, its blobs and its captures' chunks, events,
references and metadata, and up to twice that for the captures' objects, as a
listing that holds more references than one page reads is listed again. It
reads every reference object the project's captures keep, one for each seq
that refers to a blob, a simple operation unless the CDN still has it from an
earlier read: they never change, and are cached for a year. A sweep adds one
advanced operation to begin, one simple operation for every page, and one for
every 1,000 blobs it removes, and takes 70 seconds at the least: a function
another instance runs cannot be seen, so a removal waits out the time an upload
under way when the sweep began could still take, and `gc` waits with it. A
project of 30,000 objects with 1,500 reference objects costs about 30 to 60
advanced operations a report, as much a sweep, and up to 1,500 simple operations when its references were not read before: on
Hobby, a sweep a day spends most of the month's advanced operations, so do not
sweep on a schedule there. While a server offers blobs, a `have` also makes a
delete, which Vercel does not bill, and a chunk with references and a blob two:
that is how a write stops a sweep. A start, a finish and a chunk with no
references make none. Whether those deletes count against the store's rate
limit has not been measured; one that is refused fails its operation with
`503`, which the client sends again.

No request of a report or a sweep depends on the size of the project
([protocol](protocol.md#get-apicapturesviewblobs-report-blobs)): a page makes
one listing and reads at most 200 reference objects, eight at a time, and a
removal reads one object and deletes at most 1,000. A project of any size is
reported by `gc` in as many requests as it takes, each of which ends well
inside the time a function may run. A store that is rate limited ends a page
where it refuses a read, and the walk goes on from there, so that a first walk
of a project, at the 20 reads a second of Hobby, takes about a second for
every 20 reference objects, in one run of `gc`. That is the store's limit as
it is documented, and a walk of it was simulated: it has not been measured on
the real service.

Measured on filesystem storage, on an Apple A18 Pro with an SSD, with
`node test/measure/blob-walk-cost.mjs`: on a project of 100,000 reference
files in 2,000 captures, and 21,500 blobs, in three runs on either server, the
longest page took 437 ms and the median 31 to 37 ms, 522 pages in 16 to 22
seconds, and a removal of 1,000 blobs at most 215 ms. With reference files of
10 KB, of which a page's 2 MB holds 192, the longest page of a run took 141 ms.
The one request a report used to be took 22 seconds on the same 100,000 files,
and grew with them. Those are
the times of a filesystem: on Vercel Blob a page is bounded by what it asks
of the store, one listing and 200 reads, and has not been measured on the
real service.

A rebuild bundle
(`export --format bundle`) reads, besides what the reports read, each
chunk that holds a script or a stylesheet kept in its entry once, and a
blob for each file it writes ([docs/export.md](export.md#bundle)). A
snapshot shown in the web UI reads one events file a token, again from each
further instance that serves it and for what it still loads a minute on, and
a blob for each document and resource it loads, which the browser keeps for
the token's 15 minutes. No CDN keeps them: the responses are `private`, as a
URL with a token in it is a credential.

Listing `blobs` changes what the server stores, from then on: chunks and
events are stored gzip-compressed, at 15 to 30 per cent of their size, as
are blobs uploaded as text. Captures stored before stay as they are, and
both forms are read. A deployment that has listed `blobs` cannot be rolled
back to a release without the feature; see [Upgrades](#upgrades).

What blobs cost, estimated for one hour of recording a server-rendered site
(about 4,000 requests and 150 page loads) with every body, snapshots and
screenshots kept:

- **Pro** ($5 per million advanced operations, $0.40 per million simple
  operations, $0.023 per GB-month): about $0.008 in operations, and about
  $0.003 a month in storage, under 2 cents in all. Reads are billed as data
  transfer too, at a price Vercel's pricing page and its documentation do
  not agree on; your project's usage page shows what you pay.
- **Hobby** (2,000 advanced operations, 10,000 simple operations, 1 GB of
  storage and 10 GB of transfer a month): the hours of recording a month
  that fit in its operations, in the table below. Storage is the other
  limit, and the one that binds first for captures that are kept: what is
  stored counts against the 1 GB for as long as it is kept.

| Recording | Hours a month on Hobby, by operations |
|---|---|
| Network only, blobs off (the default) | about 20 |
| Standard (actions and outlines), blobs off | about 14 |
| Every body, snapshots and screenshots, blobs off: no snapshots or screenshots, and no body larger than one request carries, about 3 to 4 MB | about 12 |
| Every body, snapshots and screenshots, blobs on | about 1.5 |

Without blobs, the server stores chunks and events as they are, not
compressed, so a capture takes three to seven times the space it would with
them. An hour of network-only recording then stores about 25 to 130 MB, the
more for a site with heavy pages, where it would store 8 to 20 MB
compressed: 1 GB holds as few as 8 such hours, from this month and every
month before. Delete captures you no longer need, and watch the store's size
on your project's usage page.

To record whole sites, use a Pro plan or filesystem storage.

## Deploy with Docker

```bash
docker run -d --name netcapture \
  -p 3000:3000 \
  -v netcapture-data:/data \
  -e NETCAPTURE_SECRET="$(openssl rand -hex 24)" \
  --restart unless-stopped \
  ghcr.io/davidhill-hash/netcapture:latest
```

Or with Compose, using the [`docker-compose.yml`](../docker-compose.yml) in the
repository:

```bash
export NETCAPTURE_SECRET="$(openssl rand -hex 24)"
docker compose up -d
```

The image:

- listens on port 3000;
- stores captures in `/data` (declared as a volume);
- runs as the unprivileged `node` user;
- reports health through `GET /api/ingest`.

To build the image locally instead of pulling it:

```bash
docker build -t netcapture .
```

Print the secret a container was started with:

```bash
docker exec netcapture printenv NETCAPTURE_SECRET
```

## Run with Node.js

```bash
git clone https://github.com/davidhill-hash/netcapture.git
cd netcapture
npm ci
npm run build

export NETCAPTURE_SECRET="$(openssl rand -hex 24)"
export NETCAPTURE_DIR=/var/lib/netcapture
npm start                # listens on port 3000; use `npm start -- -p 8080` to change it
```

Run it under a process supervisor such as systemd. Example unit:

```ini
[Unit]
Description=netcapture
After=network.target

[Service]
WorkingDirectory=/opt/netcapture
EnvironmentFile=/etc/netcapture.env
ExecStart=/usr/bin/npm start
Restart=on-failure
User=netcapture

[Install]
WantedBy=multi-user.target
```

## Configuration

All configuration is through environment variables.

| Variable | Required | Default | Description |
|---|---|---|---|
| `NETCAPTURE_SECRET` | Yes | none | Shared secret for the extension, CLI and web UI. When unset, every authenticated request is rejected. Generate with `openssl rand -hex 24`. |
| `NETCAPTURE_DIR` | One of these two | none (`/data` in the Docker image) | Directory to store captures in. When set, Vercel Blob is not used. |
| `BLOB_READ_WRITE_TOKEN` | One of these two | none | Vercel Blob credentials. Set automatically when a Blob store is connected to the Vercel project. |
| `NETCAPTURE_PUBLIC_URL` | No | derived from the request | Public address of the server, for example `https://netcapture.example.com`. Written into the extension download as its default server. |
| `NETCAPTURE_MAX_CHUNK_BYTES` | No | `20000000` (`4000000` on Vercel) | Largest upload chunk accepted, in bytes, measured after decompression. Advertised to clients in the handshake. |
| `NETCAPTURE_FEATURES` | No | `policy,events`: every feature the server implements but `blobs` | The optional [protocol features](protocol.md#features) the server offers, comma separated, or `none`. A feature that is not listed is not used: without `policy`, a capture does not keep the recording settings a client sends with it; without `events`, the page activity a client records is not uploaded (events already stored are kept, but not read until the feature is listed again); and without `blobs`, a client uploads no blob, and the server stores chunks and events as they are, not compressed. Bodies already stored as blobs are kept, but until the feature is listed again the download and `view=entry` give them as references, without their content, a search does not read them, and there is no `view=blob`: a client of release 1.0 then gets no such body from `get` or `entry`. Blobs are off unless listed, for the reasons in [Blobs on Vercel](#blobs-on-vercel); a sweep removes those no capture refers to ([Backups and retention](#backups-and-retention)). A name the server does not implement is ignored, with a warning in its log. |
| `NETCAPTURE_VIEW_ORIGIN` | No | none | An origin, such as `https://view.netcapture.example.com`, to serve the snapshot viewer from, a second hostname that reaches this same server, as defence in depth: a snapshot is safe to show on the server's own origin ([SECURITY.md](../SECURITY.md)). The web UI frames it from there, its pages may, and the handshake names it as `viewOrigin`, so that the extension records nothing there. Anything that is not an `http(s)` origin is ignored, with a warning in the log, and the viewer stays on this server's origin. |
| `NETCAPTURE_REVEAL_PASSWORD` | No | none | Enables the form on the front page that displays `NETCAPTURE_SECRET` to someone who knows this password. When unset, the form's endpoint is disabled. |
| `PORT` | No | `3000` | Listening port (Docker image and `npm start`). |

`NETCAPTURE_REVEAL_PASSWORD` is a convenience for setting up additional
browsers. Anyone who knows it can obtain the secret, so use a strong value or
leave it unset. The endpoint is rate-limited per client address.

## Reverse proxies

The server works behind a reverse proxy that terminates TLS. Check three things:

- **Request body size.** Upload chunks are up to `NETCAPTURE_MAX_CHUNK_BYTES`
  before compression and are usually far smaller on the wire. The extension
  sends chunks of at most about 1.5 MB uncompressed, but other clients may use
  the full limit. nginx's default `client_max_body_size` of 1 MB is too small;
  set it above `NETCAPTURE_MAX_CHUNK_BYTES` (`32m` for the 20 MB default).
- **Response buffering and timeouts.** Downloading a capture streams a response
  that can be hundreds of megabytes. Disable response buffering for the
  application and allow long-running responses.
- **Forwarded headers.** Pass `Host` (or `X-Forwarded-Host`) and
  `X-Forwarded-Proto` so that the extension download is configured with the
  public address, for which `NETCAPTURE_PUBLIC_URL` also does. The snapshot
  viewer needs them whatever else is set: its Content-Security-Policy lets a
  snapshot load only the address the request came to, so that without them a
  snapshot shows unstyled.

Example nginx location:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 300s;
    client_max_body_size 32m;
}
```

If the proxy limits request bodies to less than 20 MB, set
`NETCAPTURE_MAX_CHUNK_BYTES` to a value below the proxy's limit so that the
server advertises a limit it can honour.

## Verify a deployment

The conformance suite exercises every endpoint the way the extension and CLI
do. It creates captures whose names start with `zzzz-verify` and deletes them
at the end of the run, including when checks fail. On a server with the
`blobs` feature it stores two blobs in the project `zzzz-verify`, the empty
one and 70 bytes of text that name the suite, at the same addresses on every
run; every other blob it sends there is one the server must refuse. It
sweeps only a project of the run's own, `zzzz-verify-sweep-<random>`, which
it leaves with no blob, and on filesystem storage with no directory, as a
sweep removes the directories it leaves empty; on Vercel Blob, where a removal
waits ([Blobs on Vercel](#blobs-on-vercel)), that adds a few minutes. It exits
with a non-zero status on failure. It does not read or
modify other captures, so it can be run against a server that holds real
data.

```bash
NETCAPTURE_SECRET=... node cli/verify.mjs https://netcapture.example.com
```

`cli/verify.mjs` has no dependencies and can be copied to another machine and
run on its own. Its last line names the optional features and views it
checked, which are those the server offers: a feature turned off with
`NETCAPTURE_FEATURES` is reported as skipped.

```
All 152 checks passed. https://netcapture.example.com conforms to netcapture protocol 1 (features: policy, events; views: chunks, chunk; ui).
```

## Upgrades

- **Vercel:** merge or pull the new version into your repository; Vercel
  redeploys.
- **Docker:** `docker pull ghcr.io/davidhill-hash/netcapture:latest`, then
  recreate the container with the same volume. With Compose:
  `docker compose pull && docker compose up -d`.
- **Node.js:** `git pull && npm ci && npm run build`, then restart the process.

The on-disk layout does not change within a major version of the server:
releases only add to it. Release notes are in [CHANGELOG.md](../CHANGELOG.md).

A server that has offered `blobs` stores what a release without the feature
cannot read in full: chunks and events compressed, which such a release
cannot read at all, and bodies kept as blobs, which it returns without their
content. Do not roll a deployment that has offered blobs back to such a
release. A deployment that has never listed them, as none does by default,
can be rolled back as before.

After upgrading the server, download the extension again from the front page
and reload it in `chrome://extensions` to get the matching version. Older
extension versions continue to work with newer servers within protocol
version 1.

## Backups and retention

- **Filesystem storage:** back up `NETCAPTURE_DIR` (the `/data` volume in
  Docker), `captures/` and `blobs/` both. Each capture is a directory under
  `captures/<project>/<id>/` and can be removed independently, but the
  bodies it keeps as blobs are under `blobs/<project>/`, shared by the
  project's captures: a capture directory copied on its own lacks them.
  Writes are atomic, so a live copy is consistent per file.
- **Vercel Blob:** captures are stored under the `captures/` prefix of the
  connected store, and blobs under `blobs/`.

netcapture does not delete captures automatically. Remove them with
`netcapture rm <id>`, from the web UI, or by deleting capture directories.
Deleting a capture leaves the blobs it refers to, which other captures of the
project may refer to as well. `netcapture gc --project <name>` sweeps the
project: it removes the blobs that none of its captures refers to and that
were uploaded more than a day ago (`--grace` for another time). A sweep of
a project that is being recorded usually removes nothing, as the project
is written while it runs, and `gc` then says to try again later; one that
runs between two of the recording's uploads removes the blobs older than
the grace no capture refers to, and none of those uploaded within it.
Nothing sweeps on its own: run it when you want the space back, by hand,
or on filesystem storage from a scheduled job; on Vercel Blob every report
and sweep costs operations ([Blobs on Vercel](#blobs-on-vercel)), so do not
schedule them on Hobby. `--dry-run` says what it would remove, and
`netcapture gc --list` which projects have blobs, those whose captures are
all deleted included. It drives the sweep a request at a time
([protocol](protocol.md#delete-apicapturesviewblobs-sweep-blobs)). A sweep
removes the files of blobs, and on filesystem storage the directories it
leaves empty, the project's own once it has no blob. On filesystem storage a
sweep waits for the uploads under way in its own process and cannot see
another's, so run one server for each data directory: with two on one
directory, a sweep on one can remove a blob an upload on the other is about to
refer to. Because captures, and the bodies kept as blobs, contain session
credentials, delete them when they are no longer needed.

## Reference server

`reference-server/server.mjs` is a single-file implementation of the protocol
with no dependencies. It stores captures on the local filesystem and includes a
minimal web UI, but not the extension download page.

```bash
NETCAPTURE_SECRET="$(openssl rand -hex 24)" \
  node reference-server/server.mjs ./captures --port 8787
```

Its defaults differ from the main application: it listens on port `8787` and
accepts chunks of up to 64 MB (`NETCAPTURE_MAX_CHUNK_BYTES`). `PORT`,
`NETCAPTURE_DIR` and `NETCAPTURE_FEATURES` are also honoured.

It listens on every interface, so that a recorder on another machine can
reach it. To keep it to one address, name it with `--host` or
`NETCAPTURE_HOST`: `--host 127.0.0.1` keeps it to this machine, as this
repository's tests do with every server they start. A flag it does not have,
or one with no value, stops it with a message: it never starts on some other
address than the one you named.

It is intended for local use and as a readable companion to the
[protocol reference](protocol.md). For a deployment, use the main application.
