# Contributing

## Development setup

Requires Node.js 22.18 or later. `npm test` runs the TypeScript in `lib/` as
it is, which Node.js does without a flag from 22.18. The application, the CLI
and the reference server run on Node.js 22 or later, as `engines` in
`package.json` says.

```bash
git clone https://github.com/davidhill-hash/netcapture.git
cd netcapture
npm ci
cp .env.example .env.local
```

Set `NETCAPTURE_SECRET` and `NETCAPTURE_DIR` in `.env.local`, then:

```bash
npm run dev
```

Load `extension/` as an unpacked extension in Chrome and set its server to
`http://localhost:3000`. The extension has no build step; reload it in
`chrome://extensions` after changing its files.

## Checks

Run these before opening a pull request. CI runs the same checks. The build
comes before the tests because `npm test` also starts the application, as last
built, to check that it goes by `NETCAPTURE_FEATURES`.

```bash
npm run typecheck
npm run build
npm test

# with a server running:
NETCAPTURE_SECRET=... npm run verify -- http://localhost:3000

# for a change to the extension, the servers or the CLI:
npm run test:browser
npm run test:compat
```

### Browser tests

`npm run test:browser` installs the extension into headless Chrome, records
pages of a local fixture site and checks what reaches the reference server.
It takes a few minutes and prints one table of results. It needs Chrome
137 or later: the installed Google Chrome is found where it usually is, and
`CHROME_PATH` chooses another binary, such as Chrome for Testing. Its
installer puts it in the current directory unless `--path` names another, so
give it one outside the checkout. It prints the path of the executable, which
is what `CHROME_PATH` takes:

```bash
npx @puppeteer/browsers install chrome@stable --path "$HOME/.cache/netcapture-chrome"
CHROME_PATH=/path/printed/above npm run test:browser
```

Each browser starts with a new, temporary profile and runs headless, so your
own Chrome profile and windows are left alone. Every server the tests start
listens on 127.0.0.1, on a port nothing else uses, and everything they start is
stopped when they end. The fixture site's hostnames (`blog.example.test` and
others) resolve only inside those browsers.

```bash
node test/e2e/run.mjs smoke websocket          # some of the scenarios
node test/e2e/scenarios/leftovers.mjs          # one scenario, with its full output
E2E_KEEP=1 npm run test:browser                # keep every run's directory
E2E_ITERATIONS=5 npm run test:browser          # repeat the race scenarios' rounds
E2E_SHARD=1/2 npm run test:browser             # the first of two shards
```

A run that fails keeps its output, including each scenario's log, the servers'
logs and Chrome's own, and says where. `E2E_OUT=<dir>` puts it in a directory
of your choice. CI runs the tests with Chrome for Testing, in four shards side
by side (each the fixture site's test and every fourth run after it), stops a
run after 4 minutes, and uploads that directory when they fail or are
cancelled.

On Ubuntu 23.10 and later, Chrome's sandbox cannot start unless Chrome has an
AppArmor profile, which Chrome for Testing does not. Allow it as CI does,
until the next reboot:

```bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

`test/e2e/README.md` describes the harness and how to write a scenario.

### Compatibility tests

`npm run test:compat` runs release 1.0.0's conformance suite and CLI against
the reference server and the application in your checkout, and this checkout's
conformance suite against release 1.0.0's reference server. It needs the
application built (`npm run build`), and the `v1.0.0` tag, which a clone made
without tags gets with `git fetch --tags`. Two more checks, release 1.0.0's
extension against this checkout's servers and this checkout's extension
against release 1.0.0's reference server, need a browser and run with the
browser tests.

### Replay test

`npm run test:replay` opens a WACZ the CLI writes in ReplayWeb.page, in
headless Chrome, as CI does in a job that does not block a merge
([docs/export.md](docs/export.md#replaywebpage)). It downloads the pinned
ReplayWeb.page release from the npm registry, checks it against the
integrity the registry publishes, and removes it when it ends: it is
AGPL-3.0, and never a dependency or a file of this repository.
`REPLAYWEBPAGE_TGZ=<path>` gives it the tarball already downloaded, which
it checks all the same; otherwise it needs the network. It finds Chrome as
the browser tests do. One of the WACZ files it opens is exported from
`test/replay/fixtures/full-site.json`, a Full-site capture the extension
made in real Chrome; `FULL_SITE_FIXTURE=1 node test/e2e/scenarios/full-site.mjs`
records it again, as a change to what a snapshot holds asks for.

## Protocol changes

The protocol is implemented in four places, which must stay consistent:

1. `docs/protocol.md`
2. the application (`app/api/`, `lib/`)
3. `reference-server/server.mjs`
4. `cli/verify.mjs`

A change to protocol behaviour must update all four, and must add or update a
conformance check. Changes within protocol version 1 must be backwards
compatible: existing extensions must continue to work with newer servers.

## Guidelines

- Keep the CLI, the reference server and the extension free of dependencies.
- A module of `cli/lib/`, and `cli/timeline.mjs`, has a hand-written `.d.mts`
  beside it that declares its exports, which `npm test` and
  `npm run typecheck` check.
- Do not commit captures, HAR files or secrets.
- Use neutral names in examples and tests (`acme-shop`, `example.com`).
- Describe the reason for a change in the commit message.
- Propose large or cross-cutting changes as a [design document](docs/design/README.md) first.
