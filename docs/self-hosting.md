# Self-hosting

The netcapture server is a Next.js application. It stores captures either in a
directory on disk or in a Vercel Blob store, and needs one required setting: a
shared secret.

- [Requirements](#requirements)
- [Deploy on Vercel](#deploy-on-vercel)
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
| `NETCAPTURE_FEATURES` | No | every feature the server implements: `policy,events` | The optional [protocol features](protocol.md#features) the server offers, comma separated, or `none`. A feature that is not listed is not used: without `policy`, a capture does not keep the recording settings a client sends with it, and without `events`, the page activity a client records is not uploaded (events already stored are kept, but not read until the feature is listed again). A name the server does not implement is ignored, with a warning in its log. |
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
  public address. Alternatively set `NETCAPTURE_PUBLIC_URL`.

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
at the end of the run, including when checks fail. It exits with a non-zero
status on failure. It does not read or modify other captures, so it can be run
against a server that holds real data.

```bash
NETCAPTURE_SECRET=... node cli/verify.mjs https://netcapture.example.com
```

`cli/verify.mjs` has no dependencies and can be copied to another machine and
run on its own. Its last line names the optional features and views it
checked, which are those the server offers: a feature turned off with
`NETCAPTURE_FEATURES` is reported as skipped.

```
All 151 checks passed. https://netcapture.example.com conforms to netcapture protocol 1 (features: policy, events; views: chunks, chunk; ui).
```

## Upgrades

- **Vercel:** merge or pull the new version into your repository; Vercel
  redeploys.
- **Docker:** `docker pull ghcr.io/davidhill-hash/netcapture:latest`, then
  recreate the container with the same volume. With Compose:
  `docker compose pull && docker compose up -d`.
- **Node.js:** `git pull && npm ci && npm run build`, then restart the process.

The on-disk layout does not change within a major version of the server.
Release notes are in [CHANGELOG.md](../CHANGELOG.md).

After upgrading the server, download the extension again from the front page
and reload it in `chrome://extensions` to get the matching version. Older
extension versions continue to work with newer servers within protocol
version 1.

## Backups and retention

- **Filesystem storage:** back up `NETCAPTURE_DIR` (the `/data` volume in
  Docker). Each capture is a directory under `captures/<project>/<id>/` and can
  be copied or removed independently. Writes are atomic, so a live copy is
  consistent per file.
- **Vercel Blob:** captures are stored under the `captures/` prefix of the
  connected store.

netcapture does not delete captures automatically. Remove them with
`netcapture rm <id>`, from the web UI, or by deleting capture directories.
Because captures contain session credentials, delete them when they are no
longer needed.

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

It is intended for local use and as a readable companion to the
[protocol reference](protocol.md). For a deployment, use the main application.
