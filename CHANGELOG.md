# Changelog

All notable changes to this project are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0] - 2026-09-17

Initial public release.

### Added

- Chrome extension that records all tabs, iframes, workers and WebSocket frames
  through the DevTools protocol, with wire-level headers and response bodies.
- Incremental, compressed upload with local persistence until the server
  acknowledges each chunk.
- Projects: captures are grouped by a project selected or created in the
  extension.
- Server with filesystem and Vercel Blob storage, deployable on Vercel, in
  Docker or as a Node.js process.
- Web UI for browsing captures by project, inspecting requests, and downloading
  or deleting captures.
- HTTP API with per-request index, single-entry and search views, and cursor
  paging.
- CLI: `projects`, `list`, `index`, `entry`, `search`, `get`, `import`, `rm`,
  `status`, `verify`.
- Protocol specification, conformance suite and a single-file reference server.

[Unreleased]: https://github.com/davidhill-hash/netcapture/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/davidhill-hash/netcapture/releases/tag/v1.0.0
