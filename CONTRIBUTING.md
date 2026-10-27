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

Run these before opening a pull request. CI runs the same checks.

```bash
npm run typecheck
npm test
npm run build

# with a server running:
NETCAPTURE_SECRET=... npm run verify -- http://localhost:3000
```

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
- Do not commit captures, HAR files or secrets.
- Use neutral names in examples and tests (`acme-shop`, `example.com`).
- Describe the reason for a change in the commit message.
