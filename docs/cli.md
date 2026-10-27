# CLI

`netcapture` lists, inspects, searches, downloads, imports and deletes captures
on a netcapture server. It is a Node.js program with no dependencies, run from
a clone of the repository, or through `npm link` as below. It is not a single
file to copy: `cli/netcapture.mjs` imports the extension's
`extension/policy.js`, which defines the recording policy it prints.

- [Install](#install)
- [Configure](#configure)
- [Commands](#commands)
- [Working with large captures](#working-with-large-captures)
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
without the [`policy` feature](protocol.md#policy).

```
$ netcapture list --project acme-shop --limit 2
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

Prints the configured server, whether a secret is set, and whether the server
accepts it.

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

## Exit status

`0` on success. `1` on any error, including an HTTP error from the server, a
capture that cannot be found, or a failed `verify` check. Error details are
written to standard error.
