# Design: page activity and full-site capture

- **Status:** Proposed
- **Date:** 2026-10-15
- **Releases:** 1.1.0 to 1.3.0, after 1.0.1
- **Protocol:** stays at version 1. Every change is additive and is negotiated between client and server.
- **Comments:** open an [issue](https://github.com/davidhill-hash/netcapture/issues), or start a discussion on the pull request that proposes this document.

This document proposes how netcapture grows from a network recorder into one that can also record what happens on the page: what was clicked and typed, and what was on screen. When asked, it can record a whole site in enough detail to study or rebuild it. It covers the recording settings, what each stream records and how, credential masking, the protocol additions, the CLI and web UI, WACZ export, project reports, testing, and the order in which the work would ship.

None of the proposed features is implemented yet; [§16.1](#161-prerequisites) lists what release 1.0.1 already provides. The other documents in [docs/](../) describe what netcapture does today, and change only when the pull requests that implement this design land. [Design documents](README.md) explains how proposals are handled.

The design builds on release 1.0.1, and "today" in this document means 1.0.1. Examples use only `acme-shop`, `blog`, `*.example.com` and `*.example.test`. A section sign (§) refers to a section of this document.

## Contents

1. [Summary](#1-summary)
2. [Streams, presets and switches](#2-streams-presets-and-switches)
3. [What gets recorded per stream](#3-what-gets-recorded-per-stream)
4. [Capture mechanics](#4-capture-mechanics)
5. [Correlation and value links](#5-correlation-and-value-links)
6. [Credential masking](#6-credential-masking)
7. [Storage, dedupe and protocol](#7-storage-dedupe-and-protocol)
8. [Read API views](#8-read-api-views)
9. [CLI](#9-cli)
10. [Web UI](#10-web-ui)
11. [WACZ export](#11-wacz-export)
12. [Project reports](#12-project-reports)
13. [Performance and size budgets](#13-performance-and-size-budgets)
14. [Testing](#14-testing)
15. [Docs, changelog and versioning](#15-docs-changelog-and-versioning)
16. [Release plan](#16-release-plan)
17. [Rejected alternatives](#17-rejected-alternatives)
18. [Risks](#18-risks)
19. [Decisions](#19-decisions)

---

## 1. Summary

### 1.1 What netcapture records today

As of 1.0.1, a capture holds network traffic only: requests, responses, wire headers, response bodies (by default text bodies up to 2 MB) and WebSocket frames. These are streamed as HAR chunks to a self-hosted server. Each top-level load gets one HAR page, titled with its URL.

A capture does not record:
- what was on screen;
- what the person clicked or typed;
- single-page-app route changes;
- console output or browser storage.

Bodies over 2 MB are dropped. Under the default `bodies: 'text'`, fonts, images and other binary bodies are dropped too. The same large script is stored again in every capture.

### 1.2 What this design adds

1. **Per-stream switches and presets.** Recording is chosen per capture in the popup. Every choice is pinned and stored in the capture's metadata as a `policy`.
   - The streams are: response bodies, actions, outlines, DOM snapshots, screenshots, console and storage.
   - The presets are **Network only**, **Light**, **Standard** and **Full site**.
   - **Network only** is the default. Its output matches 1.0.1, apart from the fixes and the credential masking listed under "Changed" in [§15](#15-docs-changelog-and-versioning).
   - Page streams run only on pages of the sites chosen at Start. The default is the site of the active tab.
2. **Live channels as they happen, in every preset from 1.1.0.** Server-sent events and WebSocket traffic are recorded as the frames arrive: a handshake entry with the real headers, then segments of frames ([§3.1](#31-network-har-entries-every-preset)). 1.0.1 writes one entry per socket, when it closes or at Stop, and drops SSE messages. This changes Network-only output too, and is listed under "Changed" in [§15](#15-docs-changelog-and-versioning).
3. **Page activity.**
   - Navigation, tabs and dialogs come from the debugger connection the extension already holds.
   - Clicks, typed values, submits, keys, scrolls, files and drags come from an isolated-world content script, each with an accessible description of its target.
   - Outlines are compact, accessibility-style text views of the page.
   - **Value links** record which typed value appeared in which request field.
4. **Full-site capture.**
   - Every response body of every type, with no configured cap. The real limits are Chrome's 32 MiB per-resource buffer and what one server request can carry.
   - DOM snapshots: the page's HTML and styles after scripts ran, with all scripts removed. Each snapshot carries a map from every resource URL it uses to the stored body for that URL.
   - Viewport screenshots.
   - Browser log messages.
   - Web Storage changes, IndexedDB schemas and cookie attributes.
5. **Store-once content addressing (`blobs`).** These are uploaded once per project, keyed by SHA-256:
   - bodies of 64 KiB or more;
   - snapshots and screenshots;
   - the stylesheets, fonts, images and media that snapshots need.

   The server verifies each object before it becomes visible. A HAR download puts entry bodies back inline, so it stays a self-contained HAR and old CLIs keep working.
6. **WACZ export.** `netcapture export <id> --format wacz` writes a WACZ 1.1.1 file that standard replay tools such as ReplayWeb.page can click through offline. netcapture writes the format itself, with no dependency.
7. **Project reports**, computed by the CLI across all captures of a project, with a local cache:
   - endpoints: method, path template, parameters and response shapes, data flows from earlier responses, and an OpenAPI 3.1 export;
   - live channels;
   - screens;
   - coverage: links, forms, buttons and clickable anchors never used, plus resources never stored;
   - a rebuild bundle that puts all of this in one folder.
8. **Mask credentials.** This switch is on by default. It masks passwords, one-time codes, card numbers, card security codes and PINs:
   - on screen: in recorded values, outlines and snapshots;
   - in network data: every URL-bearing field, request bodies, request headers and WebSocket frames sent by the page.
9. **netcapture never records itself.** Tabs on the netcapture server's origin are never attached, and the `x-netcapture-secret` header is always redacted. This lands in 1.0.1.

### 1.3 Principles

1. **Facts at record time, heuristics at read time.** The extension stores what it observed. Attribution, templating, data flows and coverage run when a capture is read, in shared dependency-free modules. They can improve without re-recording.
2. **Servers are stores.** A server never parses HTML, runs a heuristic or knows an event kind. The only new server logic is:
   - verifying blobs;
   - recording which blobs each chunk references;
   - putting entry bodies back into reads;
   - sweeping unreferenced blobs on request.
3. **Every stream is switchable, and what was on is pinned in the capture.** A stream that was off reads as "not recorded", never as "nothing happened".
4. **Old and new mix freely.** Extensions, servers and CLIs from 1.0 and from later releases interoperate. Third-party servers that passed the 1.0 suite still pass, except where they fail checks the 1.0 suite did not make ([§7.11](#711-conformance-cliverifymjs)). The v1 clarification about names made only of dots closes a security hole ([§7.3](#73-names-a-v1-clarification)). The unrecognised-field checks test a rule version 1 always had, which is how protocol 1 grows without a new version.
5. **No dependencies** in the extension, CLI or reference server, and no build step. `puppeteer-core` is a development-only dependency for the browser test job.
6. **Mask at the source, display without execution.** Masking runs before anything is written to IndexedDB. Captured HTML is never rendered where a script could run.
7. **netcapture never records itself.**
8. **Every server operation is bounded.** One request does a bounded amount of work and answers well within 20 seconds. Since 1.0.1 the extension gives up a request that takes longer than its timeout (10 s for the handshake and the project list; 30 s plus the body's send time for a POST) and sends it again later, and serverless platforms end a function that runs past their own limit. A request that does unbounded work would fail on both counts.

### 1.4 Recommendation

Ship in three minor releases after 1.0.1. The prerequisites that 1.0.1 does not cover ([§16.1](#161-prerequisites)) land first, as 1.0.2 or as the first steps of 1.1.0.

- **1.1.0: groundwork and page activity.**
  - The groundwork is what every later step stands on: new facts on network entries, fixture sites with a real-Chrome test harness and jobs against the v1.0.0 release, the `features` and `policy` handshake with chunk views, the settings model, and the network masker.
  - Page activity follows: the `events` feature, actions, typed values with on-screen masking, value links, the timeline, outlines, and a Timeline tab in the web UI. It brings the Light and Standard presets.
- **1.2.0: project reports and WACZ export.** The CLI reader and its cache, the endpoint and channel inventory with OpenAPI export, WACZ export of recorded bodies, and screens and coverage. These need no further server work and read every existing capture. Coming after page activity, screens and coverage draw on actions and outlines as well as on HTML bodies.
- **1.3.0: Full site.** Store-once blobs, rehydration and the sweep, Full-site bodies, DOM snapshots and screenshots, the background stream, the WACZ additions and the rebuild bundle.
  - The CLI folder export of snapshots comes first.
  - The in-app snapshot viewer is the last step of the release.
  - On Vercel, the operator enables blobs explicitly.

Page activity comes first because it is what a capture lacks most today, and because reports and exports are more useful once captures carry actions and outlines. Full site comes last: it depends on blobs, costs the most to store, and is the hardest to display safely.

Do not build session replay (DOM mutation streams). Outlines and value links serve agents; snapshots and WACZ serve people and rebuilding.

---

## 2. Streams, presets and switches

### 2.1 Streams

| Stream | Setting (`record.*`) | Values | What it records |
|---|---|---|---|
| Response bodies | `bodies`, `maxBodyBytes` | `none` \| `text` \| `all`; bytes, or `null` for no limit | Response bodies of the selected types, up to the cap. Request bodies are always recorded, up to `maxPostBytes`. |
| Actions | `actions` | boolean | `navigate`, `tab`, `dialog`, `click`, `input`, `submit`, `key`, `scroll`, `file`, `drag`, `mark`, `link`, `session` and `gap` events |
| Outlines | `outlines` | boolean | `outline` events: the compact visible structure of a frame, with values ([§3.4](#34-outlines)) |
| DOM snapshots | `snapshots` | boolean | `snapshot` events referencing HTML blobs, with a resource map ([§3.5](#35-dom-snapshots)) |
| Screenshots | `screenshots` | boolean | `screenshot` events referencing WebP blobs ([§3.6](#36-screenshots)) |
| Console | `console` | `off` \| `browser` | `log` events from the Log domain ([§3.7](#37-background-console-and-storage)). A `page` value (Runtime console and exceptions) is reserved for later. |
| Storage | `storage` | `off` \| `changes` | `storage` and `idb` events, plus cookie attributes on HAR cookies ([§3.7](#37-background-console-and-storage)) |

Outlines, snapshots and screenshots each work without actions. Without actions, their trigger events (`of`) are absent and only the `load`, `route`, `manual` and `stop` triggers apply.

### 2.2 Presets

| | **Network only** (default) | **Light** | **Standard** | **Full site** |
|---|---|---|---|---|
| `bodies` | `text` | `text` | `text` | `all` |
| `maxBodyBytes` | 2,000,000 | 2,000,000 | 2,000,000 | `null` (ceiling [§2.5](#25-effective-body-ceiling)) |
| `maxPostBytes` (internal) | 1,000,000 | 1,000,000 | 1,000,000 | 33,554,432 (ceiling [§2.5](#25-effective-body-ceiling)) |
| `wsFrameBytes` (internal) | 65,536 | 65,536 | 65,536 | 1,048,576 |
| `actions` | off | on | on | on |
| `outlines` | off | off | on | on |
| `snapshots` | off | off | off | on |
| `screenshots` | off | off | off | on |
| `console` | `off` | `off` | `off` | `browser` |
| `storage` | `off` | `off` | `off` | `changes` |
| Reload open tabs at Start | — | — | — | on ([§4.8](#48-tabs-open-before-start)) |
| Server features used | none | `events` | `events` | `events`, `blobs` |

- **Custom** is any combination that matches no preset. Changing any switch sets Custom, and picking a preset resets every switch.
- Presets never touch privacy settings (Mask credentials, Redact cookies and auth headers, `pageIgnore`), scope, URL filters, page sites or the upload toggle.

### 2.3 Global settings and page sites

| Key | Default | Meaning |
|---|---|---|
| `maskCredentials` | `true`; a missing key reads as `true` | [§6](#6-credential-masking) |
| `redactSecrets` | `false` | Unchanged from 1.0. Replaces cookie, authorization and API-key header values with `[redacted]`, and now also WebSocket handshake headers and cookie attribute objects. `x-netcapture-secret` is always redacted, whatever this switch says. |
| `pageIgnore` | `[]` | CSS selectors. Matching elements are never described, outlined or snapshotted. Snapshots show a placeholder of the same size. |
| `scope` | `all-tabs` | Unchanged; governs network recording |
| `includeUrls`, `excludeUrls` | `[]` | `includeUrls` filters requests only. `excludeUrls` filters requests, and also documents and frames: no agent is armed there and no `navigate` is emitted. |
| `bypassCache` | `false` | Options page only. Sends `Network.setCacheDisabled({cacheDisabled: true})` on every session. It changes how the recorded app loads, so no preset sets it. |
| `uploadEnabled` | `true` | Unchanged |

**Page sites (chosen per recording).**
- Page streams run only in tabs whose top-level document matches the recording's page sites. These streams are actions, outlines, snapshots, screenshots, console and storage. All frames of a matching page are included, cross-site payment frames among them.
- **Matching.** An entry `example.com` matches that host and any subdomain.
- **Default.** At Start, the popup proposes the host of the active tab without a leading `www.`, and the person can edit it or choose **All sites**.
- **Network recording** is unaffected: it follows `scope`.
- **Never recorded.** The netcapture server's own origin, and the snapshot view origin if one is configured, are never attached and never armed, whatever the settings say ([§4.4](#44-the-agent)).

### 2.4 Stored form and migration

- **Storage.** `chrome.storage.local.record` holds `{preset, bodies, maxBodyBytes, actions, outlines, snapshots, screenshots, console, storage, reloadAtStart}`. The presets are frozen data in `extension/policy.js`, a pure module tested in Node.
- **Migration.** When `record` is missing, it is built from the legacy `bodies` and `maxBodyBytes` keys with every page stream off. `preset` is then set to `matchPreset(record)`, which gives `network` or `custom`.
- **Rollback safety.** Every change is mirrored into the legacy `bodies` and `maxBodyBytes` keys. The legacy `maxBodyBytes` always receives `min(cap, 2,000,000)`, a number and never `null`. This value exists only for a rollback:
  - a 1.0 extension compares `size > maxBodyBytes`, so `null` (read as 0) would skip every body;
  - a cap above 2 MB would make a 1.0.0 extension wedge its uploads to a Vercel server on an entry rejected with 413 forever. 1.0.1 cuts such an entry down instead, but its body is still lost.
- **"No limit".** The options page accepts it explicitly. In 1.0, a blank or 0 cap silently becomes 2 MB (`extension/options.js`).

### 2.5 Effective body ceiling

```
chromeCeiling = 33,554,432                    (Network.enable maxResourceBufferSize; Chrome evicts larger bodies)
cap           = record.maxBodyBytes ?? Infinity
requestLimit  = maxChunkBytes − 65,536        (serialized UTF-8 bytes of one ingest request)

server has blobs:    a body ≥ blobMinBytes is kept when size ≤ min(cap, chromeCeiling) and its blob op fits
                     requestLimit (text: serialized JSON string; binary: base64). Otherwise
                     _bodySkipped: 'too-large-for-server'.
server lacks blobs:  ceiling = min(cap, chromeCeiling); an entry whose serialized size would exceed
                     requestLimit has its bodies removed: _bodySkipped: 'too-large-for-server'
```

In practice:
- On Vercel (`maxChunkBytes` 4,000,000), a body can reach about 3.9 MB as text or about 2.9 MB as binary.
- With the filesystem store (20,000,000), about 19.9 MB as text or about 14.9 MB as binary.
- On the reference server (64 MB), Chrome's ceiling decides.

Larger bodies on Vercel wait for direct uploads ([§16.3](#163-later)). The resolved ceiling goes into the policy. Bodies over `min(cap, chromeCeiling)` get `_bodySkipped: 'too-large'`, as today.

1.0.1 makes the same cut only after the server has refused an entry with 413: it removes the bodies and marks them `_bodySkipped: 'too-large'`. Here the serialized size is measured before the send, so no upload has to fail first, and the mark names the reason more precisely.

### 2.6 Pinning at Start: the `policy` object

At Start, the settings are resolved against the server handshake and frozen. The result is written to the IndexedDB `meta` store and to the worker state. A resume after a worker restart reads only this pinned copy.

```json
{
  "v": 1,
  "preset": "full",
  "bodies": "all", "maxBodyBytes": null, "bodyCeiling": 33554432, "maxPostBytes": 33554432,
  "wsFrameBytes": 1048576,
  "actions": true, "outlines": true, "snapshots": true, "screenshots": true,
  "console": "browser", "storage": "changes", "reloadAtStart": true,
  "pages": ["blog.example.com"],
  "maskCredentials": true, "maskRules": 1, "redactSecrets": false,
  "scope": "all-tabs", "include": [], "exclude": ["/analytics/"], "pageIgnore": 0,
  "bypassCache": false,
  "server": {"events": true, "blobs": true, "maxChunkBytes": 20000000},
  "extension": "1.3.0", "chrome": 131
}
```

Notes:
- The policy is at most 4 KB; filter and site lists are clipped to fit.
- `pages` is either a list of sites or `"all"`.
- The resolved values are stored, not just the preset name, because what "Full site" includes will change between versions.
- `server` records what the server accepted at Start. When it lacks `blobs`, `snapshots` and `screenshots` resolve to `false` with `"off": {"snapshots": "server", "screenshots": "server"}`, and the popup says so.

**Where the policy is written:**
- `start.policy`, sent only to servers that advertise the `policy` feature ([§7.4](#74-feature-policy)). The legacy `scope`, `bodies` and `redacted` fields are still sent; Full site sends `bodies: 'all'`.
- The `session` event at Start and at every resume, when the server advertises `events`.
- `log._capture.policy` in the extension's local Save .har.
- `netcapture import`, which copies `_capture.policy` from a netcapture HAR.

**Reading it.** The CLI `index`, `timeline` and `list` commands and the web UI print one line:

```
policy: Full site · pages blog.example.com · bodies all ≤32M · actions · outlines · snapshots · screenshots · console · storage · credentials masked · cookies kept
```

A capture without a policy prints `policy: not recorded (bodies text)`, using the legacy fields when they are present.

### 2.7 Popup and options

**Popup** (300 px wide):
1. After Project and Label comes a **Record** `<select>` with the choices Network only, Light, Standard, Full site and Custom. One muted summary line sits under it.
2. A **Pages** line: "Pages on: blog.example.com [change]", with an **All sites** choice. It appears whenever a page stream is on.
3. A `<details>` section, **Streams**, with native controls:
   - Bodies `[Text | All | None]`;
   - Cap `[1 MB | 2 MB | 10 MB | 32 MB | No limit]`;
   - checkboxes for Actions, Outlines, Page snapshots, Screenshots, Storage and "Reload open tabs at Start";
   - Console `[Off | Browser messages]`.
4. Every change is written immediately, because the popup closes on blur. While recording, the controls are disabled and show the pinned `state.policy`.
5. A privacy line, "Credentials masked · cookies kept", links to Settings.
6. The project list is cached for 10 minutes. Opening the popup does not list the server's storage every time ([§13.4](#134-reading-costs-vercel-blob)).

**Inline notes:**
- With screenshots on: "Screenshots are not masked."
- When the cached handshake lacks `events`: "This server stores network only; page activity stays in this browser (Save .har)."
- When it lacks `blobs`: "This server does not store snapshots or screenshots; bodies are limited to N MB." On Vercel the note adds: "the server operator can enable blobs".
- With Full site: an estimate, "about 50–150 MB stored per hour of use".
- When tabs were open before Start and the reload option is off: "N tabs were open before Start; their first page is incomplete [Reload]".

**While recording:**
- Counters appear only for streams that are on, for example `events 1,903 · snapshots 300 · screenshots 300 · blobs pending 4 (12.1M)`.
- A **Mark** button with an optional one-line note.
- A **Snapshot now** button, when snapshots or outlines are on.

**Options page.** The same controls set the default. A **Privacy** section holds Mask credentials, Redact cookies and auth headers, and "Never describe elements matching" (`pageIgnore`). An **Advanced** section holds `bypassCache`.

### 2.8 Per-site rules (later)

`policy.rules` is reserved but absent. Its planned shape is `[{match, streams}]`, evaluated per top-level document with the existing URL matchers. Page sites ([§2.3](#23-global-settings-and-page-sites)) are the first, simplest form of it. A tab whose effective streams change would emit a `policy` event. Servers need no change, because they store the policy opaquely.

---

## 3. What gets recorded per stream

### 3.1 Network: HAR entries (every preset)

All additions are `_` fields, which every server already keeps verbatim. The HAR stays valid 1.2.

| Field | Source | Notes |
|---|---|---|
| `_requestId` | `requestWillBeSent.requestId` | Redirect hops share it; the existing `_redirect` tells them apart |
| `_loaderId` | `requestWillBeSent.loaderId` | Joins a navigation to its document request |
| `_target` | targetInfo of the session | `{type, url}` for `iframe`, `worker`, `service_worker` and `shared_worker` sessions; absent for the tab's own page |
| `_prerender` | session subtype `prerender` | `true` on requests made before activation ([§4.7](#47-single-page-apps-the-backforward-cache-and-prerendering)) |
| `_operation` | Request body or query ([§5.5](#55-operation-names)) | e.g. `graphql:SearchPosts`, `jsonrpc:cart.update` |
| `_methodOverride` | `_method` form field or `X-HTTP-Method-Override` | `PATCH`, `DELETE` |
| `_masked` | [§6](#6-credential-masking) | At most 50 items of `{at, reason}` |
| `_segment` | Live channels (below) | `0` for the handshake entry, then `1, 2, …` |
| `postData._encoding` | `Network.getRequestPostData().base64Encoded`, or the `postDataEntries` bytes | `'base64'` for binary request bodies. Today these are stored as unmarked base64 text. |
| `_eventSourceMessages` | `Network.eventSourceMessageReceived` | `[{time, eventName, eventId, data}]`. `time` is epoch seconds (the DevTools HAR convention). `data` is clipped to `wsFrameBytes` and marked `_truncated: true`. |

**Live channels (WebSocket and EventSource) are emitted as they happen:**
- **Handshake entry** (`_segment: 0`). Emitted when the handshake completes. Its request and response headers come from `webSocketWillSendHandshakeRequest` and `webSocketHandshakeResponseReceived`, so the status is `101` with the real headers. Its `startedDateTime` comes from the handshake's `wallTime`, as in 1.0.1. 1.0.1 emits one entry per socket, only when it closes or at Stop, with empty header lists.
- **Segment entries** (`_segment: k`). Each repeats the URL, method and status, but has empty header lists. Each carries the frames received or sent since the previous segment, in `_webSocketMessages` or `_eventSourceMessages`. A segment is emitted:
  - every 10 s while frames are pending;
  - after 256 KB of frames;
  - after 500 frames;
  - when the channel closes, or at Stop.
- **Frame times.** Each frame's `time` is converted from Chrome's monotonic clock to epoch seconds, using `offset = wallTime − timestamp` taken at the handshake. 1.0.1 already does this; segments keep it.
- **On arrival, each frame is:**
  - masked ([§6.4](#64-network-data-rules));
  - fed to value linking ([§5.4](#54-value-links));
  - clipped to `wsFrameBytes` when larger, with `_truncated: true, _bytes: <original length>`. 1.0.1 appends the literal text `…[truncated]` to a frame over 64,000 characters instead, which corrupts binary base64; that stops.

Readers concatenate segments by `_requestId`; the CLI and web UI do this everywhere. A channel open for an hour therefore never sits in worker memory, never makes one oversized entry, and survives a worker restart up to its last segment. (1.0.1 cuts an oversized socket entry after a 413 by dropping the frames that do not fit, counted in `_webSocketMessagesDropped`. Segments make that cut rare.)

**Body type fix (all presets).** These now count as text in `TEXTUAL`; today they are skipped as `binary` under `bodies: 'text'`:
- `application/x-javascript`;
- `application/ecmascript`;
- every `+json` and `+xml` type;
- `application/x-ndjson`;
- `application/manifest+json`;
- small bodies with no MIME type at all.

**Revalidated responses.** Chrome returns the full body of a `304` that revalidated a cached resource, but reports no Content-Type header for it. Recording keeps the wire facts: status `304`, the body, and Chrome's `mimeType` in `content.mimeType`. Readers then apply one shared normaliser, `cli/lib/normalise.mjs`:
- a `304` with a stored body is treated as a `200`;
- Content-Type falls back to `content.mimeType`, plus `charset=utf-8` for text.

**HAR pages:**
- Ids are `page_<tag>_<n>`, unique across worker restarts (from 1.0.1).
- A navigation's page starts when its document was requested, and the document is filed under it (from 1.0.1).
- A tab already open at Start gets a page at once, marked `_baseline: true`.
- The page `title` becomes the document title, read with `chrome.tabs.get` at `Page.domContentEventFired` and re-emitted (pages are last-wins by id). The title is masked like a URL ([§6.4](#64-network-data-rules)).

**Cookie attributes** (storage stream only). HAR cookie objects gain `domain`, `path`, `expires`, `httpOnly`, `secure`, `sameSite`, `partitionKey` and `_blocked: [reasons]`. These come from `requestWillBeSentExtraInfo.associatedCookies` and from `responseReceivedExtraInfo.blockedCookies` / `exemptedCookies`, which 1.0.1 already waits for when Chrome reports them after the request finished. Cookie values follow `redactSecrets`.

### 3.2 Response bodies

| `bodies` | Recorded |
|---|---|
| `none` | Nothing. Request bodies are still recorded up to `maxPostBytes`. |
| `text` | `TEXTUAL` types up to the ceiling. Others get `_bodySkipped: 'binary'`. |
| `all` | Every type up to the ceiling. Binary bodies are stored as base64 with `encoding: 'base64'`. |

When the server has `blobs`, a body becomes a blob reference ([§7.6](#76-feature-blobs)) instead of inline text when either:
- it is at least `blobMinBytes` (65,536 bytes: the UTF-8 length of the text, or the decoded length of binary). This applies to `response.content` and `request.postData`.
- snapshots are on and the entry is a stylesheet, font, image or media resource, at any size. Snapshots can then reference it by digest ([§3.5](#35-dom-snapshots)).

Why a body is missing is recorded as:
- `_bodyUnavailable: true` when Chrome evicted the body;
- `_bodySkipped` set to `'too-large'`, `'binary'`, `'too-large-for-server'`, `'queue-full'` ([§4.11](#411-throttles-and-caps)), `'blob-rejected'` ([§7.6](#76-feature-blobs)) or `'write-failed'`, when the browser could not write the blob to the extension's storage.

Video and audio bodies are usually not retrievable from Chrome, and this is documented.

### 3.3 Actions: events

#### Event envelope (normative, in docs/protocol.md)

| Field | Req. | Meaning |
|---|---|---|
| `id` | yes | At most 64 characters, unique within the capture. The extension uses `<boot>.<counter>`, where `boot` is 6 random base36 characters, new for each worker start. |
| `kind` | yes | At most 40 characters. Kinds without a dot are reserved for netcapture; other recorders use `vendor.kind`. |
| `t` | yes | Epoch milliseconds (may be fractional), on the same wall clock as `startedDateTime` |
| `tab` | no | Chrome tab id, equal to the entry's `_tabId` |
| `frame` | no | CDP frame id, equal to the entry's `_frameId`. Omitted when unknown. |
| `top` | no | `true` for events in the top-level frame |
| `url` | no | Document URL, masked ([§6.4](#64-network-data-rules)), at most 2,048 characters |
| `page` | no | The HAR pageref current in that tab |
| `detail` | no | Everything heavy. **A row is the event without `detail`.** |

**Rules:**
- An event is at most 16,384 bytes of UTF-8 JSON. `outline` and `snapshot` events may be up to 262,144 bytes. Everything outside `detail` is at most 2,048 bytes.
- Null and false fields are omitted.
- Events are sent only to servers that advertise `events`.
- Servers store events exactly as received and never validate their kind or fields.

#### Kinds (non-normative; documented in docs/events.md)

| Kind | Source | Row fields beyond the envelope | `detail` |
|---|---|---|---|
| `session` | Start and every resume | `boot`, `resumed`, `extension`, `chrome` | `policy` |
| `navigate` | `Page.frameNavigated` and `Page.navigatedWithinDocument` (top frame); tabs open at Start; prerender activation | `how`: `load` \| `same-document` \| `back-forward` \| `existing` \| `prerender`. `type`: `navigationType`, when available. `cause`: `frameRequestedNavigation.reason` within the previous 5 s. `req`: the document request's `_requestId`. `title`. | — |
| `tab` | `tabs.onCreated` / `onRemoved` / `onActivated` for recorded tabs and tabs they open | `what`: `opened` \| `closed` \| `activated`; `opener`; `recorded` | — |
| `dialog` | `Page.javascriptDialogClosed`, or Stop while a dialog is open | `dialog`: alert \| confirm \| prompt \| beforeunload; `message` (at most 500); `result`; `value` (the prompt answer) | — |
| `click` | Capture-phase `click`, `auxclick`, `dblclick`, `contextmenu`. The target is described at `pointerdown`, and **`t` is the pointerdown time**. | `button`, `count`, `x`, `y`, `role`, `name`, `field` | `target` |
| `input` | `start`: the first `input` after focus (no value). `commit`: on `change`, `focusout`, 1 s idle, or flushed synchronously before any other action. Also a choice from a custom listbox (`via: 'option'`) and contenteditable regions (`via: 'editable'`). | `state`, `role`, `name`, `field`, `value` or `{masked}`, `checked`, `selected`, `via`, `optionValue` | `target` |
| `submit` | Form `submit` | `name`, `method`, `action` (path plus query, masked, at most 200), `override` | `target`, `submitter` |
| `key` | Enter, Escape, Tab, the arrows, PageUp/PageDown, Home/End, F1–F12, or a key with Ctrl or Meta. Never a printable key, never AltGr (`getModifierState('AltGraph')`), never Alt alone on macOS, never `isComposing`. In masked fields, only Enter and Tab. | `key`, `mods`, `role`, `name` | `target` |
| `scroll` | `scrollend`, at most once per scroller per second | `x`, `y`, `maxY`, `role`, `name` | `target` |
| `file` | A file input's `change`, or a `drop` carrying files | `via`: picker \| drop; `files` `[{name, size, type}]` (at most 20; no paths, no contents); `role`, `name`, `field` | `target` |
| `drag` | HTML5 `dragstart` followed by `drop`; or a pointer drag (pointerdown and pointerup on different elements, at least 10 px apart, at least 150 ms, no click) | `via`: html \| pointer; `dx`, `dy` | `from`, `to` (descriptor lite: role, name, testId, field) |
| `link` | Value link ([§5.4](#54-value-links)) | `e`, `req`, `at`, `match`, `masked` | — |
| `mark` | Popup Mark or Snapshot now | `text` (at most 500) | — |
| `gap` | Anything that was not recorded | `reason`, `kinds`, `dropped`, `since` | — |

`gap` reasons are `rate-limit`, `cap`, `worker-restart`, `extension-reloaded`, `queue-full`, `too-large`, `timeout`, `agent-unavailable` and `server-unsupported`.

#### Target descriptor (`detail.target`)

The descriptor is computed synchronously from `composedPath()[0]`, walking up at most 12 levels to the nearest interactive ancestor. Its cost is bounded: the name text is read with a TreeWalker that stops at 160 characters. It is at most 1.5 KB.

| Field | Content |
|---|---|
| `role` | The explicit role, or the implicit one from a small table |
| `name`, `nameFrom` | Approximate accessible name, at most 160 characters. Precedence: `labelledby` → `aria-label` → `label` → `contents` → `value` → `alt` → `placeholder` → `title` |
| `tag`, `type`, `field`, `id`, `autocomplete`, `placeholder` | `field` is the `name` attribute |
| `testId` | `data-testid`, `data-test`, `data-qa` or `data-cy` |
| `label` | Visible label text, when it differs from `name` |
| `state` | Any of required, disabled, checked, expanded, selected, readonly, invalid |
| `form` | `{name, id, method, action}`; the action is masked |
| `context` | Up to 4 ancestor landmarks or groups, e.g. `["main", "form \"Edit post\"", "row \"Spring update\""]` |
| `rect` | `[x, y, w, h]` in CSS px, relative to the frame |
| `shadow` | `open` \| `closed` when the target is inside a shadow root |
| `ignored` | `true` when the target matches `pageIgnore`. All other fields are then omitted. |

**Closed shadow roots.** `composedPath()` stops at the host. The agent then opens the root with `chrome.dom.openOrClosedShadowRoot(host)`. It finds the target with `elementFromPoint(x, y)` for pointer events, or with `activeElement` for keyboard events. If that fails, the descriptor names the host.

**Values.** A value is either:
- a string clipped to 1,000 characters (`truncated: true` when clipped), or
- `{"masked": "<reason>"}` ([§6](#6-credential-masking)).

It has no length and is never shown as a run of asterisks.

### 3.4 Outlines

An `outline` event carries one frame's visible, meaningful structure inline. It is not stored as a blob.

```json
{"id": "k3f9qa.13", "kind": "outline", "t": 1788972135310.2, "tab": 7, "top": true,
 "url": "https://shop.example.com/checkout/shipping", "page": "page_3f9a1c2e_2",
 "reason": "action", "of": "k3f9qa.12", "title": "Shipping - Acme Shop", "nodes": 41, "total": 1208,
 "detail": {"format": "outline/1", "viewport": {"w": 1280, "h": 800, "dpr": 2, "x": 0, "y": 0},
   "nodes": [
     {"d": 0, "role": "main"},
     {"d": 1, "role": "heading", "name": "Shipping address", "level": 1},
     {"d": 1, "role": "form", "name": "Shipping", "method": "POST", "action": "/api/cart/shipping"},
     {"d": 2, "role": "textbox", "name": "Full name", "field": "fullName", "value": "Jane Doe", "state": ["required"]},
     {"d": 2, "role": "textbox", "name": "Postcode", "field": "postcode", "value": "", "state": ["invalid"], "message": "Enter a postcode"},
     {"d": 2, "role": "textbox", "name": "Password", "field": "password", "value": {"masked": "password"}},
     {"d": 2, "role": "button", "name": "Continue", "type": "submit", "rect": [880, 610, 120, 40]}]}}
```

**Node fields:**
- `d` (depth), `role`, `name`, `field`, `type`, `value`, `state`, `level`;
- `href` (path, masked, at most 200 characters), `message` (`validationMessage`), `frame` (an iframe's URL), `more` (collapsed siblings);
- `rect`, on interactive nodes only;
- `text` (at most 120 characters), kept only inside main, forms, dialogs and live regions.

**What is kept:**
- landmarks and headings;
- named forms, fieldsets and groups;
- every visible control, with its value under masking;
- dialogs, alerts, status and live regions, with their text;
- tables, as the header row plus the first 20 rows;
- lists, collapsed after 50 siblings of the same role.

Clickable non-controls are kept as `role: "button"` with `implicit: true`. These are `<a href="#">`, `javascript:` anchors, elements with an `onclick` attribute, and `tabindex` elements with a role of button or link.

**Visibility.** A node is kept when `checkVisibility()` is true and it is neither `aria-hidden` nor `inert`. Hidden inputs are never included.

**Shadow DOM.** The walk enters open roots through `el.shadowRoot` and closed roots through `chrome.dom.openOrClosedShadowRoot`, and follows slot assignment (`assignedNodes({flatten: true})`). Labels are associated with controls within the same tree scope. Form-associated custom elements are reported with their `role`, or as `textbox` when they have none.

**Triggers:**
- `load` (top frame);
- `route` (same-document navigation);
- `action` (click, submit or Enter, once the page settles);
- `input` (a commit followed within 1.5 s by mutations outside the edited control);
- `manual`;
- `stop`.

A subframe is outlined only after an interaction inside it.

**Dedupe.** An outline identical to the previous one for the same frame is sent as `detail: {"same": "<event id>"}`.

**Budgets:**
- Walk at most 20,000 elements, keep at most 2,000 nodes, at most 256 KB and at most 30 ms, in `requestIdleCallback` (timeout 1 s).
- Past any budget, the outline is marked `truncated` and that frame's minimum interval doubles, up to 30 s.
- At most 1 outline per frame per second, and 1,000 per capture.

### 3.5 DOM snapshots

A snapshot is the page as it stood after scripts ran. netcapture's own read-only serializer (`extension/page/snapshot.js`) runs in the isolated-world agent and builds a string in one synchronous pass without changing the page. Selected frames serialize themselves ([§4.5](#45-iframes-popups-and-workers)). The worker then:
- stitches the frames together;
- attaches a resource map;
- stores each frame document as a blob.

**Serializer rules (`snapshot/1`):**

| Topic | Rule |
|---|---|
| Head | Starts with `<!DOCTYPE html>`, `<meta charset="utf-8">` and `<meta name="nc-snapshot" content="1; url=…; t=…">`. The URL is masked. |
| Shadow DOM | Every shadow root, open or closed, becomes `<template shadowrootmode="open\|closed" [shadowrootdelegatesfocus]>` as the host's first child |
| `<style>` | Text is taken from `sheet.cssRules`, so `insertRule` additions are kept. Every `url()` and `@import` is made absolute against the sheet's base, then rewritten to the resource layout below. Every `<` in the text is written as `\3c `, so captured CSS cannot close the element. |
| Adopted sheets | `document.adoptedStyleSheets` and `shadowRoot.adoptedStyleSheets` become `<style data-nc-adopted>` at the end of body or of the shadow root, which preserves the cascade |
| `<link rel=stylesheet>` | Kept as a link to the captured body. The agent records each sheet's `cssRules.length` the first time it sees it (a WeakMap). When the count has changed by snapshot time, the sheet is serialized from the CSSOM and hoisted instead (`data-nc-from="<href>"`). In-place `rule.style` edits and changes made before the agent first saw the sheet are not detected (documented). Cross-origin sheets whose rules cannot be read stay links. |
| Sheet cache | The WeakMap also keeps `{rulesLength, digest}` for every sheet the agent has serialized. An unchanged sheet is never serialized again; later snapshots reuse its hoisted reference. |
| Large sheets | Sheet text over 16 KB is hoisted into its own blob and referenced as `<link rel=stylesheet href="../b/<hex>.css">` |
| Form state | `value`, `checked` and `selected` are written as attributes, and textarea text as content, all under masking ([§6](#6-credential-masking)) |
| Images | `img.currentSrc` becomes `src`. `srcset` and `sizes` move to `data-nc-srcset` and `data-nc-sizes`. `blob:` sources become `data-nc-blob`. `data:` sources are kept up to 256 KB. |
| Canvas | Encoded after the synchronous walk with the asynchronous `canvas.toBlob('image/webp', 0.8)`, with a cap of 16 megapixels in total per snapshot. The result becomes a blob `../b/<hex>.webp`, set as the canvas's background. A tainted or blank canvas, or one over the pixel cap, gets `data-nc-canvas="tainted\|blank\|skipped"`. |
| Custom elements | Undefined custom elements get `data-nc-undefined`. In serialized CSS, `:not(:defined)` becomes `[data-nc-undefined]` and `:defined` becomes `:not([data-nc-undefined])`. |
| Removed | `script`, `noscript`, every `on*` attribute, `javascript:` URLs, `<meta http-equiv>` refresh / CSP / set-cookie, `<meta name=referrer>`, `<base>`, `integrity`, `crossorigin`, `nonce`, `ping`. Also links with rel preload, prefetch, modulepreload, preconnect, dns-prefetch, prerender or manifest. `<object>` and `<embed>` become placeholders. |
| Links and forms | `<a>` / `<area>` `href` moves to `data-nc-href`. Form `action` moves to `data-nc-action`, resolved against the document's original base (an empty action becomes the document URL). `formaction` moves to `data-nc-formaction`. All three are absolute and masked. No CSP can stop a click navigating away, so links must not stay live. |
| Scroll | `<a id="nc-scroll" style="position:absolute;top:<scrollY>px">` is inserted. The viewer opens `#nc-scroll`. Inner scrollers get `data-nc-scroll="x,y"`, for information only. |
| Frames | `<iframe>` and `<frame>` `src` become `nc-frame:<i>` placeholders, which the worker stitches ([§4.5](#45-iframes-popups-and-workers)). A frame that is not snapshotted keeps a placeholder with `data-nc-frame-url` (masked). `srcdoc` is removed. |
| Long runs | After 100 consecutive same-tag siblings (`tr`, `li`, `option`, grid rows and similar), the rest are written as `<!-- nc-collapsed: 4,812 more tr -->` and the parent gets `data-nc-collapsed="4812"` |
| `pageIgnore` | A matching subtree becomes `<div data-nc-ignored style="width:…;height:…">` |
| Caps | At most 100,000 elements and 8 MB per frame. At most 250 ms of main-thread time, checked every 32 nodes, before each form field and every 32 rules of a sheet serialized. Hitting a cap **truncates** rather than discards: open tags are closed and `data-nc-truncated="elements\|bytes\|time"` is set. A truncation doubles that document's minimum interval. A document truncated twice is then snapshotted only on `load` and `manual`. |

**Resource layout.** Every resource URL in the HTML, and in serialized and hoisted CSS, is written as `../w/<scheme>/<host[:port]><path>`. A query is appended as `%3F` plus the query text, so it stays part of the path. Relative to a snapshot at `s/<hex>`:
- `w/…` names a captured resource;
- `b/<hex>.<ext>` names a blob hoisted from the snapshot.

The layout is reversible. WACZ export strips the prefix, and `snapshot --urls original` restores absolute URLs.

**Resource map.** Nothing searches the capture to resolve `w/` paths. The worker resolves them once, at record time, and stores the result in the snapshot event:
- **Assets map.** The worker keeps a per-capture map, `url → {digest, mimeType, status}`, for every stylesheet, font, image and media entry it emits.
  - It is filled after masking and hashing (with snapshots on, these bodies are always blobs, [§3.2](#32-response-bodies)).
  - It is persisted in the IndexedDB `assets` store, so a worker restart does not lose it, and capped at 20,000 URLs per capture.
  - Redirect hops are recorded as `url → {redirect: target}`.
  - A revalidated `304` with a body counts as a stored body.
- **At stitch time,** `detail.resources` lists `{url, mimeType, _blob}` for:
  - every resource of the snapshot's page that finished before the stitch;
  - older entries of the capture for URLs the snapshot references, following redirects up to 5 hops.

  It holds at most 1,000 items. Referenced URLs with no stored body are counted in `missing`.

**Event shape:**

```json
{"id": "q7m2xa.33", "kind": "snapshot", "t": 1789208122110.4, "tab": 3, "top": true,
 "url": "https://blog.example.com/admin/posts/42", "page": "page_5b0e77d1_9",
 "reason": "load", "of": "q7m2xa.31", "title": "Spring update – Blog admin",
 "nodes": 5210, "bytes": 412233, "ms": 38, "missing": 3,
 "detail": {"viewport": {"w": 1280, "h": 800, "dpr": 2, "x": 0, "y": 0},
   "doc": {"mimeType": "text/html", "_blob": {"digest": "sha256:9f2c…e1", "bytes": 412233}},
   "frames": [{"path": [0], "url": "https://pay.example.test/card",
               "doc": {"mimeType": "text/html", "_blob": {"digest": "sha256:41ab…07", "bytes": 8120}}}],
   "parts": [{"mimeType": "text/css", "_blob": {"digest": "sha256:c3d0…5a", "bytes": 61877}},
             {"mimeType": "image/webp", "encoding": "base64", "_blob": {"digest": "sha256:e88f…2b", "bytes": 20410}}],
   "resources": [{"url": "https://blog.example.com/assets/app.css", "mimeType": "text/css",
                  "_blob": {"digest": "sha256:77e1…c0", "bytes": 48211}}]}}
```

Every blob a snapshot uses appears as a `_blob` member under `detail`: documents, hoisted sheets, canvas images and resources. Servers count these as references ([§7.6](#76-feature-blobs)), so the sweep keeps them.

**Triggers:**
- `load`, once the page has settled.
- `route`.
- `action`, when the settle shows the screen changed. Either rule is enough:
  - With outlines on: the new top-frame outline differs from the outline at the last snapshot by at least 10 nodes, or a node with role dialog, alertdialog, menu, tabpanel or listbox became visible.
  - With outlines off: at least 20 elements were added, a dialog or alert appeared, or a `class`, `hidden`, `open`, `style`, `aria-hidden` or `aria-expanded` change hit an element whose subtree has at least 20 elements. The subtree count is capped and stops at 20.
- `manual` (Snapshot now).
- `stop`.

A hidden tab takes its `load` snapshot when it next becomes visible. Prerendering documents are skipped.

**Rate:** at most 1 per tab per 2 s, and 600 per capture.

### 3.6 Screenshots

- **When it runs.** Only for tabs on the recording's page sites, and only when:
  - the tab is active;
  - its window is not minimised;
  - the agent reports `visibilityState === 'visible'`.
- **Capture.** On the root session, `Page.captureScreenshot({format: 'webp', quality: 60, clip})`, with a 3 s timeout:
  - `clip` is the visual viewport from `Page.getLayoutMetrics().cssVisualViewport`;
  - `scale` is `min(1, 1280 / cssWidth) / devicePixelRatio`, giving at most 1,280 image pixels across at one pixel per CSS pixel.

  Chrome encodes the WebP itself, so the worker does no re-encoding. It only hashes the bytes.
- **When.** One with each top-frame snapshot, or with each top-frame outline when snapshots are off. Rate limits match snapshots.
- **Event.** `screenshot {reason, of, w, h, detail: {image: {mimeType: 'image/webp', encoding: 'base64', _blob}}}`. A skip is recorded as `{skipped: 'hidden' | 'rate' | 'timeout' | 'cap'}`.
- **Masking.** Pixels are never masked. The popup says so next to the switch.

### 3.7 Background: console and storage

Both streams run only for documents on the recording's page sites.

**Console, `browser`** (Full site). `Log.enable` on root, iframe and worker sessions. This is not visible to the page.
- **Recorded:** `log {level, source, text (≤500), url (masked), line, req = networkRequestId}`, for warnings and errors only.
- **Dropped:**
  - entries timestamped before the attach time, because Log.enable replays up to 1,000 stored messages;
  - `source: network` failures whose request is already an entry.

Page console output and uncaught exceptions are reached only through `Runtime.enable`, which pages can detect. That value (`console: 'page'`) is deferred to a later release ([§16.3](#163-later)).

**Storage, `changes`** (Full site):

| What | How | Event |
|---|---|---|
| Web Storage | `DOMStorage.enable` on root and out-of-process iframe sessions (feature-detected). At first sight of each recorded origin, `DOMStorage.getDOMStorageItems`, with the storage id from `Storage.getStorageKey({frameId})`. | `storage {op: 'baseline', area, origin, items}`, then `storage {op: set\|remove\|clear, area, origin, key, value}` |
| IndexedDB schema | `IndexedDB.requestDatabaseNames` / `requestDatabase` / `getMetadata` at first sight of a recorded origin, on a debounced `Storage.indexedDBListUpdated` (through `trackIndexedDBForStorageKey`), and at Stop | `idb {op: 'schema', origin, db, version, stores: [{name, keyPath, autoIncrement, indexes, count}]}`. Record contents and per-store change events are not recorded. |
| Cookies | No new domain is needed | Cookie attributes on HAR cookies ([§3.1](#31-network-har-entries-every-preset)) |

Storage handling rules:
- Writes to the same key within 1 s are coalesced.
- Values up to 8 KB are stored inline. Larger values become `valueRef: {_blob}` with blobs, or `{bytes, sha256}` without.
- Keys and JSON leaves inside values are masked ([§6](#6-credential-masking)).
- Only origins of recorded documents are kept. Events are deduplicated across sessions within 100 ms, because localStorage inspector events arrive per renderer process, without a tab or frame.

### 3.8 Never recorded, whatever the settings

- the netcapture server's origin and the snapshot view origin (no attach, no agent);
- page streams for pages outside the recording's page sites;
- individual keystrokes or key timings;
- mouse movement and hover (a pointer drag yields one `drag` event, never a path);
- selection and the clipboard;
- local file paths, and the contents of files picked in an `<input type=file>` (bytes that a page uploads are network data, recorded as request bodies);
- `postMessage` and BroadcastChannel traffic;
- WebTransport data;
- IndexedDB and Cache Storage contents, and service-worker registrations;
- events with `isTrusted === false` (these never become actions; [§6.3](#63-field-classification-screen) covers how autofilled values are still masked);
- anything from unrecorded tabs, excluded frames or `pageIgnore` subtrees;
- other extensions' contexts.

---

## 4. Capture mechanics

### 4.1 Two channels

| Channel | Owns | Why |
|---|---|---|
| CDP over the existing `chrome.debugger` flat sessions | Network; navigation, dialogs and tabs; prerender; screenshots; browser log; storage | Already attached; sees every session, including out-of-process iframes and workers; invisible to the page |
| ISOLATED-world content script (the "agent") | User input, target descriptors, outlines, snapshots, live values ([§5.4](#54-value-links)) | Runs in every frame (cross-origin, `about:blank`, `srcdoc`) with `allFrames` + `matchOriginAsFallback`. Page JavaScript cannot see it. It can open closed shadow roots and read the CSSOM, form state and canvas. |

**Rejected: CDP injection** (`Page.addScriptToEvaluateOnNewDocument` + `Runtime.addBinding`). Bindings need `Runtime.enable` on every session, which pages can detect and which floods the worker with events. Out-of-process iframes would also race their own scripts.

### 4.2 CDP use per session

| Session | Today | Added, by stream |
|---|---|---|
| Root (tab) | `Network.enable` (maxTotalBufferSize 200 MiB, maxResourceBufferSize 32 MiB, maxPostDataSize), `Page.enable`, `Target.setAutoAttach` | **Actions:** handlers for `Page.frameNavigated`, `navigatedWithinDocument`, `frameStartedNavigating` (feature-detected), `frameRequestedNavigation`, `javascriptDialogOpening` / `Closed`, `windowOpen`, `domContentEventFired`, `loadEventFired`.<br>**Screenshots:** `Page.getLayoutMetrics`, `Page.captureScreenshot`.<br>**Console:** `Log.enable`.<br>**Storage:** `DOMStorage.enable`, `Storage.getStorageKey`, `Storage.trackIndexedDBForStorageKey`, `IndexedDB` schema reads.<br>**Reload at Start:** `Page.reload` / `Page.navigate`.<br>**`bypassCache`:** `Network.setCacheDisabled`. |
| `iframe` child | Same as root | Frame events; `Log.enable`; `DOMStorage.enable` |
| Worker, service_worker, shared_worker | Network | `Log.enable` (best-effort); `_target` tagging |
| `prerender` subtype | Network (today mistaken for a navigation) | Tagged; no page and no events until activation ([§4.7](#47-single-page-apps-the-backforward-cache-and-prerendering)) |

**Target bookkeeping.** `Target.attachedToTarget` now keeps `params.targetInfo` in a map of `sessionId → {type, subtype, url, targetId}`; today it is thrown away. `Target.detachedFromTarget` and `Target.targetInfoChanged` are handled.

**Timeouts.** Chrome answers no command on a tab whose page shows a dialog or is stuck in a script. 1.0.1 keeps such a tab from holding up Start, which waits at most 5 s for attaches, and Stop, which waits at most 5 s for in-flight handlers and then detaches, failing any command still waiting. The commands added here are also sent while recording, outside those waits, so every new command goes through `sendCommandWithin(target, method, params, ms)`: 10 s by default, 3 s for screenshots. A late reply is ignored.

**Never recorded: netcapture itself.** A tab showing the netcapture UI, the `/api/reveal` response, or a snapshot viewer is never recorded. In 1.0.1 this does not go through `UNATTACHABLE`. That stays a fixed pattern for pages Chrome does not let an extension debug, and it is checked only before an attach, which is not enough: since 1.0.1 a tab created at `about:blank` is attached before it navigates. Instead, `Capture` keeps the origin of the configured `serverBase` as `serverOrigin`, and `onServer(url)` tests a URL against it:
- `attachTab` lets go of a tab whose URL is on that origin (`letGo()` detaches it, and it is not listed as refused). It checks again once the attach has finished, because a tab can go there while it is being attached.
- A recorded tab whose top-level document commits a page there is let go on `Page.frameNavigated`, before any tab event reports it.
- An auto-attached worker or frame whose target URL is there is detached with `Target.detachFromTarget`.
- `Capture` emits no request whose URL or document URL is there, no WebSocket to it, and no HAR page for a top-level navigation to it.

The `x-netcapture-secret` header is a separate rule. The value of any header whose name contains `x-netcapture-secret`, in any letter case, is replaced with `[redacted]` (`SECRET_HEADER` in capture.js), whatever the redaction setting says. It is not in `SENSITIVE`, which applies only when redaction is on.

The viewer adds a second origin when `NETCAPTURE_VIEW_ORIGIN` is set ([§10.3](#103-safe-snapshot-viewer-last-step-of-13)). [Step 25](#162-steps) therefore makes the server-origin check a set of origins that includes the view origin, so every path above covers both. Adding the view origin to `UNATTACHABLE` would not: a recorded tab that navigates there, or an out-of-process frame that loads it, would still be recorded.

**Never used:**
- `DOM.enable`, `DOMSnapshot`, `Accessibility`, `Debugger`, `Input`, `Fetch`, `Emulation`, `Runtime.enable`, `ServiceWorker`, `CacheStorage`;
- `Page.handleJavaScriptDialog`, `Page.startScreencast`, `Page.captureSnapshot` (MHTML).

### 4.3 Extension modules

| File | Role |
|---|---|
| `extension/capture.js` | Network as today, plus the new entry facts, live-channel segments and `_operation` sniffing |
| `extension/policy.js` | Pure. Presets, `resolvePolicy(settings, handshake)`, `matchPreset`, page-site matching, migration. |
| `extension/mask.js` | A classic script, `(function (root) {…})(globalThis)`. It holds field classification, the key-name and card rules, `maskUrl()`, and the splicing body masker ([§6.4](#64-network-data-rules)). It is loaded as a content script, imported as a side-effect module by the worker, imported by the CLI, and loaded through `node:vm` in tests. |
| `extension/page.js` | Pure class `PageRecorder`, built like `Capture`. It turns CDP page and target events plus agent messages into events. |
| `extension/links.js` | Pure. Leaf extraction, the rings, matching and `link` events ([§5.4](#54-value-links)). |
| `extension/activity.js` | Pure. Log, DOMStorage and IndexedDB-schema events. |
| `extension/blobs.js` | Pure. Hashing (`crypto.subtle`), `isWellFormed` checks, measuring serialized size, upload planning ([§7.6](#76-feature-blobs)). |
| `extension/snapshots.js` | Pure. Frame stitching, the per-capture assets map and resource-map building ([§3.5](#35-dom-snapshots)). |
| `extension/page/describe.js`, `outline.js`, `snapshot.js`, `agent.js` | The agent: classic scripts sharing one isolated-world namespace object |
| `extension/store.js` | IndexedDB v2 ([§4.12](#412-local-queue-indexeddb-netcapture-v2)) |

### 4.4 The agent

**Permission.** `"scripting"` becomes a required permission. It adds no install warning beyond the existing `<all_urls>`, and unpacked installs never prompt.

**Registration.** At Start, when any of actions, outlines or snapshots is on:

```js
chrome.scripting.registerContentScripts([{
  id: 'netcapture-page',
  js: ['mask.js', 'page/describe.js', 'page/outline.js', 'page/snapshot.js', 'page/agent.js'],
  matches: ['<all_urls>'], allFrames: true, matchOriginAsFallback: true,
  runAt: 'document_start', world: 'ISOLATED', persistAcrossSessions: false,
}]);
```

- Tabs already attached get `chrome.scripting.executeScript({target: {tabId, allFrames: true}, files, injectImmediately: true})`.
- **Re-injection guard.** The guard checks that an existing agent is alive (`root.__netcapture?.alive()`, which tests `chrome.runtime?.id`), not merely that it exists. An agent orphaned by an extension reload sees `chrome.runtime?.id === undefined` in its next listener call. It then removes its own listeners and clears the namespace.
- The scripts are unregistered at Stop. On resume they are re-registered if missing, and attached tabs are re-injected.

**Arming.** The agent does nothing until it is armed.
1. At `document_start` it installs only a `chrome.runtime.onMessage` listener.
2. It says hello `{t: 'hello', url, top, path, prerendering}`:
   - the top frame does so at once;
   - a subframe does so only on its first trusted `pointerdown`, `keydown` or `focusin`, or when the worker asks for a snapshot.
3. The worker replies `{arm: true, boot, policy, ignore}` only when all of these hold:
   - `sender.tab.id` is in `live.attached` and the tab is not refused;
   - the tab's top-level document is on the recording's page sites;
   - the frame URL passes `excludeUrls` and is not on the netcapture server or view origin;
   - a page stream is on.

   Otherwise it replies `{arm: false}`.
4. After `attachTab` succeeds, the worker sends `{t: 'recheck'}` to the tab. Dormant agents say hello again, which covers documents that loaded before the attach finished, such as the first page of a popup ([§4.5](#45-iframes-popups-and-workers)).

When the top-level document of a tab navigates off the page sites, the worker disarms that tab's agents.

**Listeners** (armed agents only):
- Capture-phase and passive, on `window`: pointerdown, pointerup, click, auxclick, dblclick, contextmenu, input, change, focusin, focusout, submit, keydown, scrollend, dragstart, drop, pagehide, pageshow, visibilitychange, prerenderingchange.
- `preventDefault` is never called. Untrusted events never become actions.
- No MutationObserver runs except during a settle ([§4.9](#49-settle-detection-and-scheduling)).

**Transport.**
- **Port.** `chrome.runtime.connect({name: 'netcapture-page'})`.
- **Immediate:** actions and commits. A pending commit and the pending live values are flushed synchronously before any other action from the same document.
- **Batched every 250 ms:** `input start` and `scroll`.
- **Live values:** every 100 ms for masked fields, every 250 ms otherwise. They are memory-only ([§5.4](#54-value-links)).
- **Snapshot parts.** Messages are JSON, so binary parts travel as base64 strings. Each frame document and each part goes in its own message, well under Chrome's 64 MiB message limit.
- **Reconnect.** After a drop, the agent reconnects after 0.5, 1, 2 and then 5 s, and on `pageshow` with `persisted`. It buffers at most 200 messages or 512 KB; overflow becomes a `gap`.

**Disarm paths.** The worker sends `{t: 'disarm'}` to every frame of a tab, and the agent removes all listeners, when:
- the user dismisses the debugger banner for that tab (`canceled_by_user`, which marks the tab refused);
- the tab leaves scope or the page sites;
- Stop runs (after `final`);
- the agent's port reconnect gets `{arm: false}`.

Separately, the worker drops any agent message from a tab that is not in `live.attached`, from an excluded frame URL, or from a page outside the page sites, whenever it arrives.

### 4.5 Iframes, popups and workers

**Frame identity.** A content script cannot learn its CDP frame id, and Chrome has no `runtime.getFrameId`.
- **CDP frame id.** The worker maps the sender to a CDP frame:
  - the top frame uses the tab's tracked main frame;
  - a subframe uses the single CDP frame in that tab whose current URL equals the sender URL;
  - when there are several or none, `frame` is omitted and attribution falls back to the tab.
- **Frame path.** Each agent computes an index path from the top frame without messaging. `parent.frames[i] === window` is a comparison allowed across origins, so a frame can walk upward collecting indexes. The path goes in every hello and snapshot reply.

**Which frames a snapshot includes.** Ad, analytics and chat-widget frames would multiply the cost of every snapshot without helping a rebuild. A snapshot includes:
- the top frame;
- frames on the same site as the top frame;
- frames the user interacted with during the capture;
- other frames that are visible and at least 200 × 100 CSS px.

At most 8 frames are included per snapshot, in that order of preference. The others keep a placeholder with their URL.

**Snapshot stitching.**
1. The worker sends `{t: 'snap', id, frames: [paths]}` to the tab.
2. Each selected agent serializes its own document. For each of its `<iframe>` elements it writes the placeholder `nc-frame:<i>`, where `i` is the frame's index in `window.frames` (matched with `iframe.contentWindow === window.frames[i]`).
3. A parent serializes a selected same-origin child that has no agent (`about:blank`, `document.write`, sandboxed) by reading its `contentDocument`, and includes it in its reply as an extra frame.
4. After all replies, or after 1 s:
   - the worker replaces each placeholder with `../s/<child hex>` (a missing child becomes `about:blank` plus `data-nc-missing`);
   - it hashes each document;
   - it builds the resource map ([§3.5](#35-dom-snapshots)).

No `postMessage` is used, so nothing about stitching is visible to the page. The mapping is verified on the fixture site ([§14.5](#145-fixture-sites-and-real-chrome-end-to-end)).

**Popups.**
- In all-tabs scope, popups are attached as tabs of their own through `tabs.onCreated`, as in 1.0.1, not through auto-attach. A tab created at `about:blank` is attached before it navigates. A tab opened from a link or by `window.open()` can miss its first requests, so its first page may lack its document and early subresources; its agent still arms through the `recheck` ([§4.4](#44-the-agent)).
- In active-tab scope they are not followed; a `tab {what: 'opened', recorded: false}` event records that one opened.

**Workers.** Network only, plus `_target` and best-effort Log. A worker request is attributed to an action only when a value link connects them.

### 4.6 Shadow DOM

Descriptors, outlines and snapshots all traverse the flat tree:
- open roots through `shadowRoot`;
- closed roots through `chrome.dom.openOrClosedShadowRoot`;
- slot assignment through `assignedNodes({flatten: true})`.

Snapshots keep the tree structure as declarative shadow DOM. Outlines and descriptors flatten it.

### 4.7 Single-page apps, the back/forward cache and prerendering

**Same-document navigations.** `Page.navigatedWithinDocument` on the top frame produces `navigate {how: 'same-document', type}`, where type is `fragment`, `historyApi` or `other`. The worker then posts `{t: 'route'}` to the top-frame agent, which takes outline and snapshot triggers. HAR pages stay one per document. Hash routes (`#/orders/42`, `#!/orders/42`) are recognised at read time ([§12.4](#124-algorithms)).

**Back/forward cache.** `frameNavigated` with type `BackForwardCacheRestore` produces `navigate {how: 'back-forward'}`. The agent reconnects on `pageshow`.

**Prerendering.** These steps are pinned by a fixture page with speculation rules ([§14.5](#145-fixture-sites-and-real-chrome-end-to-end)); the activation signal is unverified today.
1. An auto-attached target with `targetInfo.subtype === 'prerender'` is tagged.
2. Its requests are recorded with `_prerender: true`, because they are real traffic. It opens no HAR page, emits no `navigate`, and is not the tab's pageref.
3. Activation is detected when `Target.targetInfoChanged` shows the subtype is no longer `prerender`, or by the agent's `prerenderingchange` as a fallback.
4. At activation the worker:
   - opens the HAR page for the activated document;
   - emits `navigate {how: 'prerender', req}`, with `t` set to the activation time;
   - schedules the `load` outline and snapshot.
5. Agents never snapshot while `document.prerendering` is true.
6. Read-time attribution treats `_prerender` requests as background.

### 4.8 Tabs open before Start

For each attached tab:
1. `chrome.tabs.get` gives the URL and title. A baseline HAR page (`_baseline: true`) is created.
2. A `navigate {how: 'existing'}` event is emitted.

Resources such a page loaded before the debugger attached have no bodies. Its first snapshot would render unstyled, and the WACZ would have no page for it. So when **Reload open tabs at Start** is on (the default only in Full site), each attached tab in scope and on the page sites is reloaded after attach:
- When the tab's last navigation was a GET, with `Page.reload({ignoreCache: true})`.
- Otherwise with `Page.navigate` to its URL, which does not resubmit a POST.
- Both go through `sendCommandWithin`, so a tab showing a dialog does not hold up Start; it is reloaded once it answers.

The reload produces a normal `load` with every resource recorded. With the option off, step 3 below runs on the page as it is, and the popup shows the "first page is incomplete" note.

3. When page streams are on, `executeScript` injects the agent. It arms and takes the `load` outline, snapshot and screenshot triggers once the page settles.

### 4.9 Settle detection and scheduling

**Settle.**
- After a trigger, the agent attaches a MutationObserver (`subtree`, `childList`, `attributes`, `characterData`). The page is settled after 500 ms with no mutation, or after 3 s.
- The observer counts added elements, notes dialogs and alerts, and notes visibility-toggling attribute changes on large subtrees. Those decide whether an `action` trigger takes a snapshot ([§3.5](#35-dom-snapshots)).
- The observer is disconnected once settled.
- At `load`, the agent also waits up to 1 s for `document.fonts.ready` before a snapshot.

**Order** within one settle:
1. the outline (idle callback);
2. the snapshot (synchronous walk, at most 250 ms; canvas encoding after it);
3. a request to the worker for a screenshot.

The worker serializes screenshots per tab.

### 4.10 Start, Stop, resume, worker restarts, extension updates

**Start:**
1. Handshake, within its 10 s timeout (1.0.1). If it fails, the policy is pinned with the server's support unknown, and events and blobs are held until a later handshake confirms it ([§4.12](#412-local-queue-indexeddb-netcapture-v2)).
2. Resolve and pin the policy, including the page sites.
3. Register the agent.
4. Attach tabs (never the server or view origin): baseline page, `navigate existing`, optional reload, inject.
5. Emit `session`.
6. Send `op: start`, with `policy` when the server advertises it.

As in 1.0.1, Start, Stop and the resume after a worker restart run one at a time, Start waits at most 5 s for attaches, and a Stop asked for meanwhile cuts short a Start still waiting on the server.

**Stop runs in two phases**, so no single service-worker event runs long. Chrome ends an extension service worker whose single event runs longer than 5 minutes. 1.0.1 still runs the whole Stop, the final upload and `finish` included, inside the popup's message. Its request timeouts bound each request, but a long queue against a slow server can still take minutes. Phase 1 runs in the one-at-a-time order above; phase 2 runs outside it, so a Start can begin while an earlier capture is still draining ([§4.12](#412-local-queue-indexeddb-netcapture-v2)).

*Phase 1*, inside the popup's message:
1. Set `stopping`. No new attaches (as in 1.0.1) or arming; agents get `{t: 'final'}`.
2. Wait at most 1.5 s for `stop` outlines and snapshots, and at most 3 s for final screenshots.
3. Await in-flight handlers while the debugger is still attached, for at most 5 s, as 1.0.1 does.
4. Close open live channels with a final segment, then call `capture.drain()`.
5. Run `detachAll`, which since 1.0.1 detaches every tab the extension may hold and reports any that Chrome would not detach. Unregister the agent and disarm agents.
6. Write `{recording: false, draining: true}` and reply to the popup.

*Phase 2*, from alarm ticks under the offscreen keepalive. Each tick is bounded to about 4 minutes, and each request keeps its 1.0.1 timeout:
1. Upload blobs and pinned chunks.
2. When the queue for the capture is empty, send `finish` with `entries`, `chunks` and `events`.
3. Clear `draining`.

A worker restart during draining resumes the drain and never re-attaches tabs. Every op is idempotent, so a timed-out request is retried. Two-phase Stop is a prerequisite that 1.0.1 does not cover ([§16.1](#161-prerequisites)).

**Resume** after a worker restart while recording:
1. Read the pinned policy and create a new `boot`.
2. Attach every tab in scope, as 1.0.1 does. A debugger session belongs to the extension, not to the worker, and Chrome refuses a second attach from the same extension, so after a restart the refusal usually means the tab is already held:
   1. Attach. If Chrome accepts, the tab is new.
   2. If Chrome refuses, enable the domains anyway (`Network.enable` and the rest of `enableDomains`). Commands reach only this extension's sessions, so if that works, the tab is adopted, and `Target.setAutoAttach` reports its attached children again.
   3. Otherwise the refusal is reported, once per tab.

   1.0.0 forgot such a tab and could not detach it at Stop.
3. Re-register and re-inject the agent.
4. Emit `session {resumed: true}` and `gap {reason: 'worker-restart', since}`.
5. In-memory rings and live values are lost, so value links do not cross the gap. The assets map survives in IndexedDB.

**Extension update or reload.** Chrome detaches every debugger session and orphans content scripts. On the new worker's start, a capture whose state is `recording` resumes as above:
- re-attach;
- re-register;
- `executeScript` into attached tabs (the liveness guard lets the new agent in);
- `gap {reason: 'extension-reloaded'}`.

A capture that is `draining` continues its drain. The IndexedDB upgrade to v2 is additive.

**Minimum Chrome.** `minimum_chrome_version: "125"`, already required for flat debugger sessions. `chrome.dom.openOrClosedShadowRoot` (88), `matchOriginAsFallback` (119) and `scrollend` (114) are all older. `Page.frameStartedNavigating` and `TargetInfo.subtype` are feature-detected.

### 4.11 Throttles and caps

| What | Limit | Overflow |
|---|---|---|
| Agent actions | Token bucket of 20 per second per tab, burst 100 | `gap {reason: 'rate-limit'}`, at most once a second |
| Scroll | 1 per scroller per second | Dropped silently |
| Links | 20 per entry; 50,000 per capture | `gap` |
| Outlines | 1 per frame per second; 1,000 per capture | `outline {skipped}` |
| Snapshots | 1 per tab per 2 s; 600 per capture; 250 ms each; at most 8 frames | `snapshot {skipped}` |
| Screenshots | 1 per tab per 2 s; 600 per capture | `screenshot {skipped}` |
| `log` | 10 per second per tab; 2,000 per capture | `gap` |
| `storage` | 50 per second, coalesced; 10,000 per capture | `gap` |
| Response bodies in flight in the worker | 128 MiB in total, counted by `content.size` and covering fetch, masking and hashing | Further bodies wait. A body Chrome evicts while waiting gets `_bodyUnavailable`. |
| Local blob queue | 1 GiB (with `unlimitedStorage`) | Snapshots and screenshots are skipped; bodies of `blobMinBytes` or more get `_bodySkipped: 'queue-full'` |

Each kind has its own cap, so a noisy kind can never crowd out actions.

### 4.12 Local queue (IndexedDB `netcapture` v2)

**Stores.** The `onupgradeneeded` step for `oldVersion < 2` adds:
- `events` (autoIncrement);
- `blobs`, keyed `[captureId, digest]`, with value `{blob, bytes, encoding, state}`;
- `assets`, keyed `[captureId, url]`, with value `{digest, mimeType, status, redirect}`.

Every queued record carries its capture id. The capture's `{serverBase, project}` is pinned in `meta`, so leftovers after Stop upload to the server they were recorded for. The next Start's `clearAll` removes only records of finished, fully uploaded captures.

1.0.1 keeps one stopped capture's leftovers, with the project and settings it started with, and Start refuses to begin until they are uploaded or the person discards them. With two-phase Stop a capture can start while an earlier one is still draining, so records are keyed per capture instead (a prerequisite, [§16.1](#161-prerequisites)).

**Batching.** `selectBatch(entries, events, pages, budget)` is a pure function:
- the budget is counted in UTF-8 bytes, as servers count them (1.0.1 counts characters of the JSON);
- pages and events count against it;
- events take up to 500 items or half the budget;
- a batch may contain events only.

**Pinned seq** (a prerequisite, [§16.1](#161-prerequisites)). 1.0.1 commits a chunk's seq in the same transaction that deletes its batch, but takes a fresh batch from the queue on each attempt. Here:
- The items of seq N are pinned before the first send and resent identically.
- A re-pinned seq that once carried events always sends the `events` field.

**Flush triggers.** The existing triggers, plus 200 pending events or 10 s after the first unsent event.

**Holding.**
- **Unknown handshake** (a network failure): events and blobs are held, and the handshake is retried on every tick.
- **No `events`:** events stay local and are exported by Save .har; the popup says so.
- **No `blobs`:** the policy already turned snapshots and screenshots off, and bodies fall back to the server limit.

**Blob uploads** run before the chunk that references them ([§7.6](#76-feature-blobs)). A chunk is never sent until all its blobs are confirmed present on the server.

**Save .har** (local export) is assembled as a `Blob` from parts, where 1.0.1 builds one string and a `data:` URL:
- JSON text pieces;
- the stored blob bodies, base64- or text-encoded on the fly.

An object URL is created in the offscreen document (reason `BLOBS`) and downloaded, so the export is not bounded by V8's string length. When the local data for a capture exceeds 2 GiB, the popup warns that the export may fail and recommends uploading.

---

## 5. Correlation and value links

### 5.1 One clock

| Source | Time |
|---|---|
| Entries | `startedDateTime`, from `requestWillBeSent.wallTime`, at millisecond precision |
| WebSocket frames, SSE messages | Monotonic timestamps converted with the handshake's `wallTime − timestamp` offset |
| Agent events | `Date.now() − (performance.now() − event.timeStamp)`, computed in the listener. This does not drift across sleep or on long-lived tabs. |
| CDP events without a timestamp | The worker's `Date.now()` on receipt. A `navigate` with `req` is placed at the start of its document request. |
| `log` | Its own epoch timestamp |

Readers sort by time, never by `n`, because entries arrive in completion order. Events come first in a tie. Matching tolerates 20 ms of skew.

### 5.2 Join keys

| Event side | Entry / index row side |
|---|---|
| `tab` | `_tabId` / `tab` |
| `frame` | `_frameId` / `frame` |
| `page` | `pageref` / `page` |
| `navigate.req`, `log.req`, `link.req` | `_requestId` / `req` |
| `link.e`, `outline.of`, `snapshot.of`, `screenshot.of` | Event `id` |

Under the `events` feature, servers must include `page`, `frame`, `req`, `initiator`, `op` and `target` on index rows whenever the entry has the field ([§7.5](#75-feature-events)). Without them, these joins would silently fail.

### 5.3 Facts recorded at record time

| Fact | How |
|---|---|
| Navigation → document request | `navigate.req`: the Document request in that frame whose `loaderId` equals the navigation's `loaderId` |
| Navigation cause and type | Chrome's `frameRequestedNavigation.reason` and `navigationType` |
| Log message → request | `log.req` = `networkRequestId` |
| Typed value → request field | `link` events ([§5.4](#54-value-links)) |
| Snapshot, outline or screenshot → trigger | `of` |
| Snapshot → stored resource bodies | `detail.resources` ([§3.5](#35-dom-snapshots)) |
| Single-endpoint operation | `_operation` ([§5.5](#55-operation-names)) |

Data that flows from one response into a later request (created ids, CSRF tokens, cursors) is a read-time report ([§12.4](#124-algorithms)), not a recorded fact.

### 5.4 Value links

Value links are emitted as `link` events and matched as plain text in worker memory. Nothing they use is persisted except the link itself.

```json
{"id": "q7m2xa.36", "kind": "link", "t": 1789208121031.8, "tab": 3,
 "e": "q7m2xa.27", "req": "6120.311", "at": "form:post[title]", "match": "exact"}
```

**Kept in worker memory only** (never queued, persisted or uploaded; lost on restart):
- **Commit ring:** per tab, the last 200 commits (input commit, option, file, prompt answer) from the last 30 minutes.
- **Live values:** per field, the latest value plus up to 20 distinct recent values, for 60 s. They come from the agent's throttled `live` messages. Linking uses all of them. Masking uses only the latest and the committed value ([§6.4](#64-network-data-rules)).
- **Leaf ring:** per tab, the leaves of requests and sent frames from the last 60 s, at most 2,000.

**Leaves** are extracted from each entry's URL and request body and from each sent frame. At most 1 MB is parsed and at most 5,000 leaves are kept:
- `query:<name>`;
- `form:<name>` (urlencoded; `+` decodes to a space);
- `body:$.a.b[0]` (JSON, including a JSON string inside a form or JSON leaf, one level deep);
- `part:<name>` (multipart text parts and file names);
- `path:<index>`;
- `ws:<i>:$.path` (WebSocket frames sent by the page, linked as each frame arrives).

**Matching.** Values are compared as:
- `exact`: trimmed;
- `case`: case-folded;
- `digits`: digits only, when there are at least 6;
- `option`: a listbox choice's name or `optionValue`;
- `typing`: equal to a live value seen before the commit;
- `prefix`: the leaf has at least 3 characters, is a prefix of a live value, and the request started while that field was being edited in the same tab, within 10 s.

**Constraints:**
- Values shorter than 4 characters, and booleans, link only within 10 s in the same tab.
- A request can link only to a field it started after: its start time must be at least that field's first `input` (or the commit time, when there was no typing) minus 20 ms. This stops values the page already showed from being linked backwards.

**Emission.** A link is emitted by whichever side arrives second:
- when an entry or sent frame is emitted, its leaves are compared against the commit ring and live values;
- when a commit arrives, it is compared against the leaf ring, which catches autosave and typeahead requests that finished before the commit.

Duplicates per `(e, req, at)` are dropped.

**Masked values** are still linked. The link carries `masked: '<reason>'` and never the value, because linking runs on the unmasked entry in the worker just before masking.

### 5.5 Operation names

These are recorded at emit time on `_operation` and shown in index rows as `op`.

| Protocol | Rule | Example |
|---|---|---|
| GraphQL | POST JSON (an object or a batch array), or a GET query, with `operationName`. Otherwise the name parsed from `query` (`query\|mutation\|subscription <Name>`). Otherwise a persisted-query hash prefix. Otherwise `anonymous`. | `graphql:SearchPosts`, `graphql:A,B,C(+2)`, `graphql:#3f9a1c2e` |
| JSON-RPC | Body has `jsonrpc: "2.0"` and a string `method`; batches are joined | `jsonrpc:cart.update` |
| Method override | `_method` form field or `X-HTTP-Method-Override` header | `_methodOverride: "PATCH"` |

Other single-endpoint patterns are left to read-time rules ([§12](#12-project-reports)): tRPC (already in the URL path) and front controllers routed by `?action=`.

### 5.6 Read-time attribution (`cli/timeline.mjs`, shared by the CLI and the web UI)

**Triggers:** `click`, `submit`, `key`, `input` (start and commit), `file`, `drag`, `dialog`, and `scroll` (for XHR and Fetch only).

**Rule.** A request is listed under the latest trigger in its tab whose window `[A.t − 20 ms, min(next trigger, A.t + 10 s))` contains its start. The rule means "started after", never "caused by". Scoring only decides whether a request is shown or folded.

| Signal | Score |
|---|---|
| Method other than GET (including `_methodOverride`) | +3 |
| Document, XHR, Fetch, EventSource, WebSocket | +2 |
| Same frame as the action | +2 |
| Initiator `script` | +1 |
| Starts within 100 ms | +1 |
| Image, Font, Stylesheet, Media, Ping, Manifest | −2 |
| Polling: same method + URL without query + `op`, at least 3 times in the previous 30 s | −3 |
| `_prerender`, or a service-worker `_target` without a link | Background |

**Labels:**
- `exact`: navigation-document and log links;
- `likely`: a score of at least 3, or the request carries a linked value;
- `nearby`: otherwise.

Linked values are printed as facts ("carries e27 form:post[title]"). Background requests fold into "+N background". Live-channel segments are concatenated by `_requestId` before attribution.

### 5.7 Snapshots, outlines and screenshots in time

- "The page at time T in tab X" is the latest top-frame outline or snapshot with `t ≤ T`.
- `--at r618` uses that request's start time.
- `of` names the action whose settle produced the snapshot.

---

## 6. Credential masking

### 6.1 The switch

**Mask credentials** (`maskCredentials`) is on wherever the key is absent, so new installs and upgrades both get it. It covers **class A** secrets, the ones a person types:
- passwords and passphrases;
- one-time, backup and recovery codes;
- card numbers and card security codes;
- PINs;
- security answers;
- seed phrases and private keys.

**Class B** credentials are issued by machines: cookies, bearer tokens, access, refresh and id tokens, client secrets, API keys, CSRF tokens, and OAuth `code` and `state`. They are not part of this switch. The existing **Redact cookies and auth headers** switch is unchanged and covers headers only. Bare `token`, `secret`, `key`, `auth`, `code` and `state` keys in bodies are therefore not masked; in request bodies they are usually machine-issued.

**The netcapture secret** (`x-netcapture-secret`) is always redacted, by both switches' code paths, whatever their settings.

Masking request bodies changes default network output: login bodies are masked. This is listed under "Changed" in the CHANGELOG and shown once in the popup after an upgrade.

### 6.2 Where it runs

| Data | Where | When |
|---|---|---|
| Recorded values, outlines, snapshots (including every URL they contain), storage keys and values | In the agent (isolated world) | Before a value leaves the renderer |
| Every URL-bearing field ([§6.4](#64-network-data-rules)), request bodies, request headers, Basic auth, sent WebSocket frames, page titles | In the worker, in `Capture.emit`, and per frame on arrival | After value links are computed, before `onEntry`. Plaintext never reaches IndexedDB, an upload or Save .har. |
| Log text, storage values seen through CDP, CDP-reported event URLs | In the worker, in `activity.js` and `page.js` | Before queueing |

`maskUrl()` is deterministic for the key-name and card rules, so the agent and the worker mask the same URL to the same string. The resource map ([§3.5](#35-dom-snapshots)) therefore matches the paths that snapshots write.

### 6.3 Field classification (screen)

| Class | Rule |
|---|---|
| `password` | Any element that has ever been `type=password` during the capture. A WeakSet makes this sticky, so show-password toggles do not leak. |
| By autocomplete | Token list parsing, so `billing cc-number` and `section-a cc-csc` match. `current-password` and `new-password` → password; `one-time-code` → one-time-code; `cc-number` → card; `cc-csc` → card-security-code; `cc-exp*` → card. |
| By name | Key words from `name`, `id` and the accessible name, split on non-alphanumerics and camelCase boundaries ([§6.4](#64-network-data-rules) vocabulary) |
| Composite fields | A run of adjacent inputs (single characters, or 3–4 characters for card groups) in one form, not separated by other controls, is one composite field. It is classed one-time-code when the boxes are `inputmode=numeric` with `maxlength=1`, or any of them has `autocomplete=one-time-code`. It is classed card when the joined value passes the card rule. Its joined value is the field's value. |
| `card` by value | Input values only ([§6.4](#64-network-data-rules) card rule) |

Classification is per element. The class travels with the element's `live` messages to the worker.

**Autofill.** Password managers fill fields with untrusted events, which never become actions. To mask what they filled anyway, on every trusted submit, Enter or click inside a form the agent reads every masked-class field of that form, composite fields included, and sends them as live values before the action is flushed.

### 6.4 Network data rules

**Key-name rule.** A string or number leaf is classified by its own key and its parent key:
- Keys are split on `[`, `]` and `.`.
- They are then split into words on non-alphanumerics and camelCase boundaries, lower-cased, with trailing digits dropped.
- Booleans, nulls and empty strings are never masked.

The rule also applies to request header names other than the standard ones. `X-OTP` and vendor one-time-code headers (`x-*-otp`) have their value masked.

| Reason | Words or phrases |
|---|---|
| `password` | password, passwd, passwort, kennwort, pwd, pw, pword, pass, passphrase, passcode, senha, contrasena, contraseña, wachtwoord, salasana, losenord, "mot de passe" |
| `one-time-code` | otp, totp, hotp, "one time", "verification code", "verify code", "mfa code", "2fa code", "tfa code", "sms code", "backup code", "recovery code", "recovery key" |
| `card` | "card number", cardnumber, "cc number", ccnum, "credit card", "debit card"; `pan` with a digits-only value; `number` under a parent key containing "card" |
| `card-security-code` | cvv, cvv2, cvc, cvc2, csc, cvn, cav2, "security code", "card code", "card verification" |
| `pin` | pin, "pin code" |
| `credential` | "security answer", "secret answer", "memorable word", "memorable information", "seed phrase", mnemonic, "private key" |

**Card value rule.** A whole leaf matching `^\d[\d -]{10,22}\d$` is masked when it has 12–19 digits, a brand prefix and length from the IIN table, and passes Luhn. The brand prefixes are:
- Visa 4;
- Mastercard 51–55 and 2221–2720;
- Amex 34 and 37;
- Discover 6011, 644–649 and 65;
- JCB 3528–3589;
- Diners 30, 36, 38 and 39;
- UnionPay 62;
- Maestro, RuPay, Verve and Troy (prefixes from the IIN table);
- Mir 2200–2204;
- UATP 1.

The rule is skipped when the key words include id, ids, uuid, guid, ref, order, invoice, tracking, phone, tel, msisdn, imei, iccid, gtin, ean, upc, isbn, sku, ts or timestamp. Inside free text of at most 4 KB, only grouped forms match (4-4-4-4[-3], 4-6-5).

**Live-value rule.** The values used are the latest live value and the committed value of each masked field, never intermediate typing states.
- In parsed bodies, queries, forms, sent frames and header values, a leaf equal to one of these values (or to its URI-encoded, `+` or JSON-escaped form) is masked, whatever its key.
- In unparseable text, a value of at least 6 characters is replaced as a substring, but only at non-alphanumeric boundaries.
- Values shorter than 4 characters are never used.

**URL-bearing fields.** `maskUrl()` (key-name rule on query names, card rule on values, live-value rule, and the password in userinfo) runs on:
- `request.url` and `queryString`;
- the `:path` pseudo-header;
- the Referer, Origin, Location, Content-Location and Link headers;
- `_initiator.url` and initiator stack frame URLs;
- `_target.url`;
- HAR page titles and every event `url`;
- the snapshot meta tag, `data-nc-href`, `data-nc-action` and `data-nc-formaction`;
- `log.url`;
- `detail.resources` URLs.

For each tab, the worker keeps a map from each original document URL to its masked form, so that URLs reported by the agent and by CDP agree. A login form sent with GET would otherwise leak the password into `:path`, every later Referer and every subresource initiator.

**Other locations covered:**
- GraphQL `variables`, inline string arguments in the query text, and the `variables` and `extensions` query parameters of GET requests;
- XML element and attribute text;
- one nested level of JSON or form data inside a string;
- `Authorization` and `Proxy-Authorization` Basic headers, re-encoded as `user:[masked:password]`.

**Splicing, never re-serialising.** A linear tokenizer for JSON, urlencoded, multipart text parts and XML records the `[start, end)` span and the key path of each leaf. Only the matched spans are replaced in the original text, so untouched values keep their exact bytes: large integers, number formatting and percent-encoding are preserved. A body with no match comes out byte-identical.
- **Over 1 MB:** structured parsing stops. The body gets the linear key scan (`"key":"…"`, `key=…`), the grouped-card scan and the live-value pass.
- **Binary bodies:** a binary body containing a live value of a masked field has its `postData.text` dropped, and `postData._masked: 'whole'` is set.

### 6.5 Representation

| Where | Form |
|---|---|
| Network data | The leaf is replaced with `[masked:<reason>]`, percent-encoded in URL and form contexts and always a JSON string in JSON. Keys and their order are unchanged and `params` are updated, so the body stays parseable. When a body was masked, `request.bodySize` becomes the masked length and the `Content-Length` request header is rewritten to match. `_masked` records this as `{at: "header:content-length", reason: "length"}`. The secret's length then cannot be recovered. |
| Entries | `_masked: [{"at": "body:$.user.password", "reason": "password"}, {"at": "header:authorization", "reason": "password"}]`, at most 50 items. Because the policy carries `maskRules`, an entry without `_masked` means nothing matched. |
| Events and outlines | `{"masked": "<reason>"}`, with no length |
| Snapshots | `value="••••••••"` (always 8 bullets) plus `data-nc-masked="<reason>"`; an empty field stays empty. Masked `<select>` elements lose their `selected`. Hidden inputs and `<meta>` tags named with class A words or csrf / xsrf / nonce / token have their values removed and get `data-nc-masked="token"`. |
| Links | `masked: "<reason>"`, never a value |

### 6.6 Not masked (documented in SECURITY.md)

- Response bodies, except the exact whole-leaf echo of a live masked value. Confirmation pages and API-key reveal pages remain.
- Page text, `data-*` attributes, URLs carrying class B tokens, and canvas content (for example signature pads).
- Screenshots.
- Class B credentials everywhere, unless Redact cookies and auth headers is on, which covers headers only.
- Storage values holding bearer tokens. A capture with the storage stream on is as sensitive as one with cookies.

Masking is data minimisation, not a security boundary. A capture is still a credential.

### 6.7 Masking downstream

- **WACZ export** strips the secret headers by default, including `x-netcapture-secret`, and re-applies the network masker to request bodies. Storage, log and other background events stay out of it unless asked for ([§11.10](#1110-secrets)).
- **The inventory cache and examples** mask at digest time ([§12.3](#123-digests-facts-only-masked)).
- **OpenAPI export** defaults to no examples.
- **Snapshot folder exports** carry their own CSP ([§9](#9-cli)).

---

## 7. Storage, dedupe and protocol

### 7.1 Rules

- **Protocol 1.** Every addition stays inside protocol 1. `PROTOCOL_VERSION` stays 1 in all copies.
- **Parity.** Each protocol change lands in one PR together with docs/protocol.md, `app/` + `lib/`, `reference-server/server.mjs` and `cli/verify.mjs`, plus conformance checks. A protocol addition never merges without reference-server and verify parity.
- **Additive.** Fields, ops and views are added without a version bump. Unknown fields are ignored.
- **Single files.** `cli/verify.mjs` and `reference-server/server.mjs` each stay a single dependency-free file that implementers can copy and run on its own.
- **Feature names** without a dot are reserved for netcapture. Other implementations use `vendor.name`. Features are independent: `blobs` does not require `events`, and the reverse is true too.

### 7.2 Capabilities (`GET /api/ingest`)

```json
{
  "protocol": 1,
  "server": "netcapture",
  "storage": "filesystem (/data)",
  "maxChunkBytes": 20000000,
  "encodings": ["gzip", "identity"],
  "views": ["index", "entry", "search", "projects", "chunks", "chunk", "events", "event", "blob", "blobs"],
  "features": ["policy", "events", "blobs"],
  "ui": "/captures"
}
```

- `features` is a list of strings. When it is absent, there are no optional features. A server lists a feature only when it implements the whole bundle.
- **Operator switch.** `NETCAPTURE_FEATURES` (a comma-separated list) sets what the server advertises:
  - the filesystem store, the Docker image and the reference server default to `policy,events,blobs`;
  - the Vercel Blob backend defaults to `policy,events`, and advertises `blobs` only when the operator lists it.

  An unadvertised feature's ops answer `400 unknown op`. This is how an operator keeps one Full-site user from triggering Vercel Hobby's 30-day Blob lockout.
- **Blob size.** One `blob` op must fit in `maxChunkBytes`; there is no separate blob size field.
- **Views.** Clients must check `views` before using a view. Unknown views on 1.0 servers stream the whole HAR, and this design does not change that rule.

### 7.3 Names (a v1 clarification)

A `project` or `captureId` made only of dots (`.`, `..`, `...`) is `400`. In 1.0.0 such names pass the name pattern, so an authenticated request with a dot-only project name can reach outside its project, and a delete can remove other projects' captures. Servers also bound their path checks to the `captures/` and `blobs/` roots separately.

The fix ships in 1.0.1, with a SECURITY.md note addressed to implementers of third-party servers. The conformance checks are written so that they cannot harm a server that is still vulnerable ([§7.11](#711-conformance-cliverifymjs)).

### 7.4 Feature `policy`

- **`start`.** It may carry `policy`, a plain object of at most 4 KB. A server advertising `policy`:
  - stores it in metadata;
  - returns it in the start reply's `capture`, in list rows and in `view=index` metadata;
  - keeps it on `finish`.
- **Invalid policy.** A non-object, or one over 4 KB, is dropped silently and never causes a 400.
- **Who receives it.** The extension sends `policy` only to servers that advertise it.
- **Doc wording.** In docs/protocol.md, under `op: "start"`, the sentence "The server stores the fields as the capture's metadata" is corrected to say that it stores the listed fields.

### 7.5 Feature `events`

**`chunk` op:**

```json
{"op": "chunk", "captureId": "20260912-101500-blog-admin", "project": "blog", "seq": 4,
 "entries": [], "pages": [], "events": [{"id": "q7m2xa.29", "kind": "click", "t": 1789208121004.3, "tab": 3}]}
```

Reply: `{"ok": true, "seq": 4, "entries": 0, "events": 1}`

A server that advertises `events`:
1. Stores events at `(project, captureId, seq)`. A non-empty array replaces what is stored; an absent field or `[]` means no events at this seq, and removes any stored ones.
2. Includes `events: <number stored>` in every chunk reply, 0 when there are none. This is the ack echo.
3. Stores events as received. It never rejects one for its kind or fields, and it accepts a chunk with events and no entries.
4. Serves `view=events` and `view=event`. Event rows carry `n` and `seq`.
5. Includes `page`, `frame`, `req`, `initiator` (type only), `op` and `target` (type only) on index rows whenever the entry has the corresponding field.
6. Appends `log._events` to the HAR download.
7. Stores a numeric `events` count from `finish`.

**Client rule.** If events were sent and the reply lacks a numeric `events` equal to the count, the client does three things. It keeps the events locally, stops uploading events for that capture, and emits `gap {reason: 'server-unsupported'}`. This guards against a server rolled back to a version without events.

### 7.6 Feature `blobs`

**Scope: per project.**
- `have` answers only for the project in the request, so probing whether content exists in another project is impossible by construction.
- Sweeping a project frees only its own blobs.
- There is no cross-project dedupe inside a server.

**Reference definition (normative).** A reference is an object that meets all three conditions:
- it has a `_blob` member whose value is an object with a string `digest` matching `sha256:<64 lowercase hex>` and a non-negative integer `bytes`;
- it has **no** `text` member, not even `""` or `null`;
- it sits in one of exactly these places:
  - `entries[*].response.content`;
  - `entries[*].request.postData`;
  - anywhere under `events[*].detail`.

A `_blob` anywhere else, for example in pages or `_capture`, or a malformed `_blob`, is not a reference and is stored as is. References whose blob was never uploaded ("dangling") are accepted.

```json
"content": {"size": 1931774, "mimeType": "application/javascript",
            "_blob": {"digest": "sha256:<64 lowercase hex>", "bytes": 1931774}}
```

- **Digest.** SHA-256 over the bytes: the UTF-8 encoding for text, and the decoded bytes for base64 bodies (the referencing object keeps `"encoding": "base64"`).
- **Typing.** A blob is untyped bytes. The referencing object carries the media type and the output encoding.

**What becomes a blob** (client rules, when `blobs` is advertised):
- `response.content` and `request.postData` of at least `blobMinBytes`;
- stylesheet, font, image and media bodies of any size, when snapshots are on;
- snapshot documents, hoisted sheets, canvas images and screenshots;
- storage values over 8 KB.

Masking runs before hashing. Strings that fail `isWellFormed()` stay inline.

**Ops** (all on `POST /api/ingest`; `captureId` and `project` are required, as for every op; the capture need not exist yet):

| Op | Body | Reply |
|---|---|---|
| `have` | `{op: "have", digests: [≤100]}` | `{ok, missing: [...]}`. A malformed list, or one with more than 100 digests, is 400. |
| `blob` | `{op: "blob", digest, bytes, text \| data}` (`data` is base64) | The server decodes the payload and checks its length and SHA-256. Only then does it store it at the final address, and it replies `{ok, digest, bytes}`. A mismatch is 400 and stores nothing. A malformed digest is 400. Both `text` and `data` present is 400. A request over `maxChunkBytes` is 413 `{error, maxChunkBytes}`, as for chunks. Uploading an existing digest again is 200. |
| `chunk` echo | — | When the chunk is stored, the reply adds `refs: <number of distinct digests referenced by this chunk's entries and events>` |

**Client flow per batch:**
1. Collect the references.
2. Send `have` for body and asset digests not yet confirmed in this capture. Screenshots and snapshot documents rarely recur, so they skip `have` and are uploaded directly.
3. Upload what is missing, at most 2 at a time. The client measures the real serialized UTF-8 size first. A blob whose op would not fit `maxChunkBytes − 65,536` never becomes a reference: its body gets `_bodySkipped: 'too-large-for-server'`, or the snapshot part is skipped.
4. Send the pinned chunk.
5. When the ack's `refs` matches, mark the blobs uploaded.

**Error handling:**
- A blob rejected with 400 has its referencing entry rewritten before pinning, to `_bodySkipped: 'blob-rejected'`.
- If an ack lacks a matching `refs` echo, the server rolled back or advertised the feature falsely. The client then **re-pins** that seq once with bodies inline; this is the one sanctioned re-pin. Entries whose inline form would not fit get `too-large-for-server`, and event references are dropped from the re-pinned events with a `gap`. The client then stops using blobs for the capture.
- An unknown-op 400 on `have` also stops blob use for the capture.

**Integrity.** Unverified bytes never sit at a final address. Dedupe makes a corrupt object sticky (every later `have` would report it present), so verification happens before the write. `view=blob` sends `Repr-Digest`, and the CLI verifies every blob it saves.

**Rehydration.** Only entry references are put back:
- the HAR download;
- `view=entry`;
- `view=search` with `blobs=on`.

Mechanics:
- Only chunks whose text contains `"_blob"` are parsed; the others are spliced as stored.
- A referencing object gains `text`, streamed from the blob:
  - UTF-8 text through `TextDecoder({stream: true})`, with each piece escaped by `JSON.stringify(piece).slice(1, -1)` (verified to equal escaping the whole string);
  - base64 in 3-byte-aligned pieces.
- `_blob` stays in the output.
- A missing blob gives `_blobMissing: true`.

Event references (snapshots, screenshots, storage values) are **never** rehydrated. Old clients do not read `_events`, and inlining them would add tens of megabytes per hour to every download. Readers fetch them with `view=blob`.

**Refs per seq.** Whenever a chunk with at least one reference is stored, the server writes `captures/{p}/{id}/refs/{seq}.json`, the sorted distinct digests that chunk references. It computes them anyway for the `refs` echo. The file is replaced together with its chunk, and deleted when a replacing chunk has no references or the capture is deleted. Chunks that arrive after `finish` (leftover uploads, re-pins) therefore stay correct, and `finish` reads nothing.

**Reports and sweep:**
- `GET /api/captures?project={p}&view=blobs` returns a read-only report `{project, blobs, bytes, referenced, unreferenced, unreferencedBytes}`.
- `GET /api/captures?view=blobs` (no project) returns `{projects: [{project, blobs, bytes}]}`. It includes projects that have blobs but no captures, which no other listing shows.
- `DELETE /api/captures?project={p}&view=blobs[&grace=86400]` sweeps:
  1. Record the start time T. List the project's capture objects, to find every `refs/` file and the newest write time.
  2. Read every `refs/{seq}.json`.
  3. List `blobs/{p}/` and select blobs that nothing references and that are older than `grace` seconds (default 86,400; `0` purges at once).
  4. Immediately before deleting, list the project's capture objects again. If anything was written at or after T, delete nothing and answer `409 {error: "project written during sweep", retryAfter}`. A project that is being recorded is therefore never swept.
  5. Delete, and reply `{ok, removed, bytes, kept, keptBytes}`.

Sweeps run only when asked: `netcapture gc` and a UI **Reclaim space** button. Deleting captures never triggers one. One race remains: a `have` that answered "present" for an old unreferenced blob just before a sweep. It is rare, and it shows as `_blobMissing`, never as silent corruption.

**Read contract:**
- `view=blob` needs an existing capture id in its path. It resolves the digest within the project and does not check that this capture references it.
- On Vercel, a deleted blob can still be served from the CDN for up to 60 s. Blobs are immutable, so this exception to "reads reflect completed writes" is documented for deleted blobs only.

**Backends:**

| Backend | Specifics |
|---|---|
| Vercel Blob | `blobs` is advertised only when the operator lists it. Private objects, `addRandomSuffix: false`, `allowOverwrite: true`. Blobs get a long `cacheControlMaxAge` and are read with `useCache: true`: they are immutable, and cache hits cost no operations. Chunks, events, refs and metadata keep `useCache: false`. `have` is one `head()` per digest, run 10 at a time (100 digests take about 5 s at Hobby's 20 per second). A blob is one `put`. Rate-limit errors become 503 with `Retry-After`. |
| Filesystem / reference server | Two-hex-character shards. A blob is written to `blobs/{p}/tmp/<random>` and renamed into place after verification. `mtime` serves as the upload time. The reference server grows by about 200 lines using `node:crypto` and stays one file. |
| Relational (docs/implementing-a-server.md) | `blobs(project, digest, bytes, data, uploaded_at)` and `refs(project, id, seq, digest)` |

**Compression at rest.** The Next app stores chunks, events and text blobs (those uploaded with `text`) gzip-compressed. Digests stay over the raw bytes, and reads decompress. Every reader in both servers sniffs the gzip magic bytes (`1f 8b`), which JSON never begins with, so existing uncompressed data and mixed directories keep working. Text compresses to roughly 15–30 %, which matters most where storage is the binding limit (Vercel Hobby's 1 GB). A capture's `bytes` is its stored size.

### 7.7 Chunk views (`views`: `chunks`, `chunk`; no feature)

| View | Returns | Cost |
|---|---|---|
| `GET /api/captures/{id}?project=&view=chunks` | `{capture, chunks: [{seq, bytes, events}]}`. `events` is the size of that seq's events file, or 0. | One listing; nothing is parsed |
| `GET …&view=chunk&seq=N` | `{capture, seq, entries, pages}` as stored, plus `events` when the server advertises `events`. `_blob` references are **not** rehydrated. A missing seq is 404; a malformed seq is 400. | Reads one object by a known path; streamed by splicing |

Views that existed in 1.0 (download, entry, search) rehydrate entry references. New views return the stored form.

### 7.8 Storage layout (both implementations)

```
captures/{project}/{id}/meta.json
captures/{project}/{id}/chunks/000004.json      gzip at rest in the app
captures/{project}/{id}/pages/000004.json
captures/{project}/{id}/events/000004.json      events feature; as received
captures/{project}/{id}/refs/000004.json        blobs feature; digests referenced by seq 4
blobs/{project}/sha256/{hh}/{hex}               blobs feature; verified bytes
blobs/{project}/tmp/{random}                    filesystem writes in progress
```

- Blobs live in a sibling root. Never put them under `captures/{project}/`, where listings treat the third path segment as a capture id.
- Nothing below a capture may be named `meta.json`.
- Project rows in `view=projects` are unchanged. Blob totals come only from `view=blobs`, which is called on demand.
- Backups must include `blobs/`. Copying a single capture directory is no longer enough; use `get` and `import`.

### 7.9 HAR download

- Entry references are rehydrated, so the file is a valid, self-contained HAR as far as old clients are concerned.
- A capture with events ends `…],"_events":[…]}}`. Events files are spliced in seq order, as stored, and their references stay references.
- A capture without events or blobs downloads **parsed-equal** to 1.0: the same JSON values, though whitespace and escaping may differ between implementations.
- Agents should read views, not `get`.

### 7.10 Compatibility matrix

| Client | Server | Behaviour |
|---|---|---|
| Extension 1.0 | Any later server | Unchanged. The extra `events: 0` and `refs` echoes are ignored. Index rows gain optional fields. |
| Extension ≥1.1 | 1.0, or a third-party server without `features` | Network capture as in 1.0.1, plus the new `_` entry facts, live-channel segments and masking. No `policy` is sent. Page activity is held locally (Save .har), with a popup notice. From 1.3, snapshots and screenshots resolve to off, and bodies are inline up to the server limit. |
| Extension ≥1.1 | Server with `events`, without `blobs` (from 1.3, the Vercel default) | Page activity is uploaded. From 1.3, Full-site bodies are capped to the server limit (`too-large-for-server`), and snapshots and screenshots are off, with a notice. |
| Extension ≥1.3 | Server with `events` and `blobs` | Everything |
| Any | Handshake unknown | Hold locally and retry every tick. Nothing is sent before support is confirmed. |
| Extension ≥1.3 | Advertises `blobs`, but the `refs` echo is missing | Re-pin the seq inline once; blobs off for the capture |
| Extension, uploads off | — | Everything stays local. Save .har rehydrates from the local blob store. |
| CLI 1.0 | Any later server | Unchanged. `get` and `entry` return rehydrated bodies. `import` of a later HAR works, because a `_blob` next to `text` is not a reference. |
| CLI ≥1.1 | 1.0 server | `timeline`, `events`, `event`, `fields` and `outline` exit 1 with `this server does not store page activity (no "events" feature)`. From 1.2, `endpoints`, `channels`, `screens`, `coverage` and `export` read through the streamed-HAR splitter. `snapshot` and `screenshot` (1.3) need `blobs`. |
| CLI 1.2 | Server with `blobs` | Chunk views return entry references as stored, not rehydrated ([§7.7](#77-chunk-views-views-chunks-chunk-no-feature)). The 1.2 reader therefore reads each entry that has one again with `view=entry&n=`, a 1.0 view that rehydrates, so exports and reports see every body, at one extra request per such entry. From 1.3 the reader follows references itself with `view=blob` ([§12.2](#122-reading-and-cache)). |
| CLI ≥1.2 | Local `.har` file | `endpoints`, `channels`, `export`, `screens` and `coverage` accept `--file <path.har>` |
| Server rolled back from 1.3 | — | Stored entry `_blob` references are spliced raw, so those bodies are missing from downloads until a server with blobs is restored. Documented in self-hosting.md. |
| Third-party server that passed the 1.0 suite | Later suite | Passes, except for checks the 1.0 suite did not make, each group printed under its own heading. A failure under `v1 clarifications` (dot-only names) is a security bug to fix. A failure under `unrecognised fields` is an interoperability bug: version 1 has always required servers to ignore fields they do not recognise, and a server that refuses them breaks clients that send fields added to protocol 1 later. Neither is a new requirement. Feature sections print `skip`. |

### 7.11 Conformance (`cli/verify.mjs`)

Feature sections are gated on the handshake and print `skip  events: not advertised`. `--assume <feature>[,…]` runs a section even when the feature is not advertised, so implementers can build a feature before clients start using it. The summary names what was exercised, for example `All <n> checks passed. http://localhost:8787 conforms to netcapture protocol 1 (features: policy, events, blobs; views: chunks, chunk, blobs; ui)`. Fixtures stay on `*.example.test` with `zzzz-verify*` ids.

docs/implementing-a-server.md gains rows for `policy`, chunk views, `events` and `blobs` in its "Suggested order" table.

**v1 clarifications** (printed under their own heading; safe against vulnerable servers). The dot-only checks ship in 1.0.1 and this design does not change them. The `v1 clarifications` section of 1.0.1's `cli/verify.mjs`, and the paragraph under "Suggested order" in docs/implementing-a-server.md, are the reference for them. In outline, each request is one whose effect on a server that still accepts dot-only names is known:
1. "a read with project ".." returns 400". This is a read-only probe, `GET /api/captures/zzzz-verify-probe?project=..&view=index`. A vulnerable server answers 404. The result gates nothing: a server can check names on reads and not on uploads, so a refused read says nothing about a `start`.
2. For each pair of names, a `finish` goes first and the `start` follows only if that finish was refused: "a finish with a captureId made only of dots returns 400", then "a start with a captureId made only of dots returns 400"; "a finish with project ".." returns 400", then "a start with project ".." returns 400". A finish writes nothing for a capture that does not exist, and both pairs resolve, as a path, to a capture under the random name `zzzz-verify-dots-<random>`. When the finish is not refused, the start is not sent, because that server would write it outside the capture, and verify prints that it was skipped.
3. "a delete with project ".." returns 400". The id is the same random name, so even a vulnerable server would resolve it to a path that does not exist. No delete ever uses a dot-only id.

**unrecognised fields** (printed under their own heading). docs/protocol.md has always said that servers must ignore fields they do not recognise, since that is how protocol 1 grows without a new version, but the 1.0 suite did not test it. These are not clarifications: a server that fails them is not unsafe, but it breaks clients that send fields added to protocol 1 later.
- "a start with an unrecognised field returns 200";
- "a chunk with an unrecognised field returns 200";
- "an unrecognised chunk field does not change the index".

**handshake:**
- "features, when present, is an array of strings";
- "views includes events and event when features includes events";
- "views includes blob and blobs when features includes blobs";
- `view=projects` is tested when advertised.

**chunk views** (when advertised):
- "chunks lists seqs in order with byte sizes";
- "chunk returns the stored entries";
- "concatenated chunks equal view=index in count and order";
- "a missing seq is 404"; "a malformed seq is 400";
- "a chunk does not resolve in another project".

**index rows:** "rows never carry bodies".

**policy:**
- "start stores the policy object";
- "the policy is returned in list rows and index metadata";
- "finish keeps the policy";
- "a policy over 4 KB is dropped, not rejected".

**events:**
- "a chunk with events reports the count"; "a chunk without events reports zero";
- "a chunk with events and no entries is stored";
- "a repeated chunk replaces its events";
- "a chunk with an absent or empty events field removes stored events";
- "events are returned as stored, including unrecognised fields";
- "view=events is JSON with the protocol header";
- "view=events lists all rows in seq order with n from 0 and seq";
- "event rows contain no detail" (the fixture's `detail` holds a marker string that must be absent);
- "view=events with after returns only later rows";
- "view=event returns the full record";
- "view=event without n is 400"; "out of range is 404 with count";
- "index rows carry page, frame, req, initiator, op and target when the entry has them";
- "finish stores the events count";
- "the download carries log._events in seq order";
- "a download with events is valid JSON with an unchanged entry count";
- "a capture without events downloads parsed-equal to its chunks";
- "events do not resolve in another project".

**blobs:**
- "have reports unknown digests as missing";
- "have with more than 100 digests is 400";
- "a text blob uploads and have stops reporting it";
- "a binary blob uploads";
- "a repeated upload returns 200";
- "a digest mismatch is 400 and the digest stays missing";
- "a length mismatch is 400";
- "a malformed digest is 400";
- "text and data together is 400";
- "a blob request over maxChunkBytes is 413";
- "view=blob returns the bytes with octet-stream, nosniff, attachment, a sandbox CSP and Repr-Digest";
- "view=blob without the secret is 401"; "an unknown blob is 404";
- "a blob uploaded to one project is missing in another";
- reference vectors: "the chunk reply echoes refs, counting a digest once"; "a _blob with text \"\" or text null is not a reference"; "a _blob in pages is not a reference"; "a malformed _blob is not a reference"; "a dangling reference is accepted";
- "the download rehydrates content and postData";
- "a dangling reference downloads with _blobMissing";
- "the download leaves event references as references";
- "view=entry rehydrates; view=entry with blobs=refs does not";
- "index rows report hasBody, posted and blob for blob bodies";
- "search with blobs=on finds text inside a blob";
- "view=blobs reports blob counts";
- "a sweep with grace=0 removes unreferenced blobs and keeps referenced ones". The results are checked with `have`, never with reads, because CDN caches may serve deleted blobs for a short time.

**cleanup:** "delete removes events and refs".

**Pre-release on Vercel.** `netcapture verify <preview-url> --assume blobs` runs against a preview with blobs enabled. It includes a capture of more than 12,000 entries, to prove that `index`, `events` and `search` stream.

---

## 8. Read API views

All are `GET /api/captures/{id}?project=…` unless noted. The secret is always sent in the header. `index`, `events`, `search` and `entry` must stream: they splice rows into the array as the HAR download already does. Vercel rejects buffered responses over 4.5 MB, which a buffered index reaches at about 10,000 rows.

| View | Response | Notes |
|---|---|---|
| none (download) | HAR, entry references rehydrated ([§7.9](#79-har-download)) | Unchanged contract |
| `index` | `{capture, count, entries: [row]}`, streamed | Under `events`, rows carry `page`, `frame`, `req`, `initiator` (type only), `op`, `target` (type only) whenever the entry has them. Under `blobs`, `hasBody` and `posted` are true for `_blob` bodies, and `blob: true` marks rows with any blob body. |
| `entry&n=` | `{capture, n, entry}`, streamed and rehydrated | `blobs=refs` returns the stored form. The web UI uses it, so it never pulls a 30 MB body only to truncate it. |
| `search&q=&in=` | As today, streamed | Inline bodies as today. Text blobs are searched only with `blobs=on`, each distinct digest read once, at most 200 per request (the reply reports `blobsSearched` and `blobsSkipped`). Base64 bodies are excluded. |
| `chunks`, `chunk&seq=` | [§7.7](#77-chunk-views-views-chunks-chunk-no-feature) | Stored form |
| `events[&after=n]` | `{capture, count, events: [row]}`, streamed | Every row, as stored minus `detail`, with `n` and `seq` prepended. `n` is zero-based across seq order, then array order. |
| `event&n=` | `{capture, n, event}` | Stored form, not rehydrated. A missing or invalid `n` is 400; out of range is 404 `{error, count}`. |
| `blob&digest=sha256:<hex>` | Raw bytes, streamed | Headers: `Content-Type: application/octet-stream`, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: private, max-age=86400, immutable`, `Repr-Digest: sha-256=:<base64>:`, `x-netcapture-protocol: 1`. Resolves within the project only. |
| `GET /api/captures[?project=]&view=blobs` | Blob report ([§7.6](#76-feature-blobs)) | With `blobs`; called on demand only |
| `DELETE /api/captures?project=&view=blobs` | Sweep ([§7.6](#76-feature-blobs)) | With `blobs` |

**Not added:**
- a server-side `timeline` or inventory view;
- `search in=events`, which would put typed values into URLs and access logs;
- a server-side WACZ view (later, optional).

**App-only routes.** These are not part of the protocol, and they live outside `/api/`, which protocol.md reserves:
- `GET /view-token?project=&id=&seq=&event=`, authenticated by the secret header. It returns `{base: "/view/<token>/", expires}` ([§10.3](#103-safe-snapshot-viewer-last-step-of-13)).
- `/view/<token>/…` serves the snapshot viewer.

---

## 9. CLI

**General rules:**
- **Structure.** The CLI becomes a directory of dependency-free ES modules under `cli/` (entry `cli/netcapture.mjs`). It imports `extension/mask.js`. docs/cli.md and architecture.md are updated to drop "a single Node.js script". Modules that the web UI imports (`cli/timeline.mjs`, `cli/lib/*.mjs`) ship a hand-written `.d.mts`. A unit test asserts that each module's exports equal the declared names, and the app's typecheck covers their use.
- **Flags and references.** Every flag takes a value, for example `--frames on` and `--format json`. Events are referred to as `e<n>` and requests as `r<n>`.
- **Untrusted text.** Strings from the page are always printed in double quotes, with control characters and ANSI escapes escaped and lengths clipped (names at 80 characters, text at 120). docs/cli.md says these strings are untrusted data.
- **Capability checks.** A command that needs a feature or view calls the unauthenticated `GET /api/ingest` first, and exits 1 with a clear message when it is missing.
- **Formats.** Reports offer `--format text|json`.

### Existing commands, changed

```
$ netcapture status
server      https://captures.example.com  netcapture · protocol 1 · filesystem (/data)
features    policy, events, blobs
views       index, entry, search, projects, chunks, chunk, events, event, blob, blobs
limits      request 20.0M
cache       ~/.cache/netcapture · 14 captures · 61.3M

$ netcapture projects
acme-shop              12 captures   84.1M  newest 20260909-1642
blog                    9 captures  112.0M  newest 20260912-1015

$ netcapture list --project blog
20260912-101500-blog-admin  [blog]
  2026-09-12 10:15   4212 requests  1903 events   61.4M  Full site  walk through admin
20260910-091500-new-post  [blog]
  2026-09-10 09:15    944 requests                 7.3M  policy not recorded  new post

$ netcapture index 20260912-101500-blog-admin --project blog --limit 3
policy: Full site · pages blog.example.com · bodies all ≤32M · actions · outlines · snapshots · screenshots · console · storage · credentials masked · cookies kept
3 of 4212 requests
    0  200 GET       41ms   112K  https://blog.example.com/admin/posts
    1  200 GET      143ms   1.9M  https://blog.example.com/assets/app.bundle.js  (blob)
    2  200 POST      64ms    6K  https://blog.example.com/graphql  graphql:SearchPosts
```

`import` uploads `log._events`, and stores large bodies as blobs, when the server advertises those features:

```
$ netcapture import walkthrough.har --project blog
uploading 4,212 entries · 1,903 events · 214 bodies as blobs (96.1M; 61 already stored)
imported as 20261014-091200-walkthrough [blog]
```

`get` is unchanged and writes a HAR whose entry bodies are rehydrated.

### `timeline <id> [--tab <n>] [--around <ref>] [--from <hh:mm:ss>] [--to <hh:mm:ss>] [--grep <re>] [--limit <n>] [--requests api|all|none] [--frames on|off] [--format text|json]`

The default limit is 200 lines, with a summary header. For agents, windowing with `--around` is the documented default.

```
$ netcapture timeline 20260912-101500-blog-admin --project blog --around e29 --limit 12
20260912-101500-blog-admin [blog]  policy: Full site · credentials masked
1903 events · 4212 requests · 12 lines around e29
requests are listed under the last action before they started; only "exact" links are recorded facts

10:15:18.550  e27  input     textbox "Title" [field=post[title]] = "Spring update (revised)"
                     r611  200 POST   /admin/posts/42/autosave      +470ms  likely · carries e27 form:post[title]
10:15:21.004  e29  click     button "Save"
10:15:21.031  e30  submit    form "Edit post" (POST /admin/posts/42, override PATCH)
                     r618  302 POST   /admin/posts/42               +27ms   doc · carries e27 form:post[title], e28 form:post[status]
10:15:21.402  e31  navigate  https://blog.example.com/admin/posts/42  "Spring update – Blog admin"  (load, cause formSubmissionPost)
                     r619  200 GET    /admin/posts/42               +398ms  doc  exact: navigation
                     +23 background (stylesheet, script, image, font)
10:15:22.110  e33  snapshot  "Spring update – Blog admin" · 5,210 nodes · 412K · after e31
10:15:22.140  e34  screenshot 1280x800 · 54K · after e31
```

`--frames on` interleaves WebSocket and SSE messages, concatenated across segments, by their wall-clock times, for example `10:15:22.900  ws recv  r402#17  {"event":"post.updated","id":42}`.

### `events <id> [--kind <list>] [--tab <n>] [--grep <re>] [--after <n>] [--limit <n>] [--format text|json]`

```
$ netcapture events 20260912-101500-blog-admin --project blog --kind click,input --limit 4
4 of 1903 events (click, input)
   e19  10:15:12.881  tab 3  input   searchbox "Search posts" [field=q] = "draft"
   e23  10:15:14.106  tab 3  click   link "Edit" in row "Spring update"
   e27  10:15:18.550  tab 3  input   textbox "Title" [field=post[title]] = "Spring update (revised)"
   e29  10:15:21.004  tab 3  click   button "Save"
```

### `event <id> <e#>`

Prints the stored record as JSON, like `entry`. `_blob` references are shown, not expanded.

### `fields <id> [--grep <re>]`

Built from `link` events and index rows only; it needs no entry fetches.

```
$ netcapture fields 20260912-101500-blog-admin --project blog
4 requests carry values entered on the page
r214  POST  https://blog.example.com/session
        e8   textbox "Email" [field=session[email]]         form:session[email]
        e9   textbox "Password" [field=session[password]]   form:session[password]  <masked password>
r402  GET   https://blog.example.com/admin/posts?q=draft
        e19  searchbox "Search posts" [field=q]             query:q (prefix while typing)
r618  POST  https://blog.example.com/admin/posts/42
        e27  textbox "Title" [field=post[title]]            form:post[title]
        e28  combobox "Status" [field=post[status]]         form:post[status] (option "Published" = published)
r622  POST  https://blog.example.com/admin/posts/42/cover
        e26  file "Cover image" [field=post[cover]]         part:post[cover] (cover.jpg)
```

### `outline <id> [<e#>] [--at <ref>] [--frames top|all]`

```
$ netcapture outline 20260909-164200-checkout --project acme-shop e13
e13  https://shop.example.com/checkout/shipping  "Shipping - Acme Shop"  tab 7  after e12 click button "Continue"  1280x800
- main
  - heading "Shipping address" [level=1]
  - form "Shipping" (POST /api/cart/shipping)
    - textbox "Full name" [field=fullName] [required] = "Jane Doe"
    - textbox "Postcode" [field=postcode] [invalid] = ""
      message "Enter a postcode"
    - textbox "Password" [field=password] = <masked password>
    - button "Continue" [type=submit]
  - status "Shipping options updated"
(41 of 1,208 elements shown; hidden and decorative elements omitted)
```

### `snapshot <id> <ref> [--out <dir>] [--urls folder|original]`

`<ref>` is a snapshot event, or the nearest snapshot at or after an action or request.

```
$ netcapture snapshot 20260912-101500-blog-admin e33 --project blog --out snap-e33
wrote snap-e33/ · s/9f2c…e1.html (412K) · 2 frames · 41 resources · 1 from capture 20260910-091500-new-post · 3 missing (missing.txt)
open snap-e33/index.html; scripts were removed when the page was recorded
```

**Folder layout:**
- `index.html`, a meta refresh to `s/<hex>.html#nc-scroll`;
- `s/` with the frame documents;
- `r/<hex>.<ext>` with every resource, hoisted sheet and canvas image, named by digest with an extension from its MIME type;
- `urls.json`, mapping each file to its original URL and to the capture it came from;
- `missing.txt`.

**How the folder is built:**
- The folder must work opened from disk, so the CLI rewrites every `../w/…` and `../b/…` reference in HTML and CSS to `../r/<hex>.<ext>`. It uses literal-prefix string replacement driven by the snapshot's resource map, with no HTML parsing. This sidesteps file names that are illegal on some systems (`host:port`), `%3F` decoding, collisions between `/a` and `/a/b`, case-insensitive volumes, and stylesheets without an extension.
- `url()` and `@import` in CSS files are resolved against their original URL and rewritten by the same module as the viewer (`cli/lib/css-urls.mjs`).
- URLs missing from the map are looked up in other captures of the same project, through the inventory cache's URL-to-digest map, and marked `from capture <id>` in `urls.json`.
- Every exported HTML document gets `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file: data:; style-src 'self' file: 'unsafe-inline'; font-src 'self' file: data:; media-src 'self' file:; frame-src 'self' file:">`. Nothing can load from the network or run, even if the serializer missed something.

`--urls original` writes a reading copy for agents instead. It restores absolute `href`, `action`, `formaction`, `src` and `srcset` from the `data-nc-*` attributes and the `../w/` prefix, so the HTML shows the real site URLs.

### `screenshot <id> <ref> [--out <file>]`

```
$ netcapture screenshot 20260912-101500-blog-admin e31 --project blog
wrote 20260912-101500-blog-admin-e34.webp (1280x800, 54K, 10:15:22.140, after e31)
```

### Reports

The algorithms are in [§12](#12-project-reports). Common flags:
- `--project <p>`, required unless the server has a single project;
- `--capture <id>[,<id>]`;
- `--file <path.har>`;
- `--origin <host>`;
- `--rules <file>`;
- `--refresh <id>|all`;
- `--format text|json`.

```
$ netcapture endpoints --project acme-shop
acme-shop · 14 captures (Sep 1 – Sep 14) · 18,412 requests · 38 API endpoints on 2 origins
cache: 13 captures cached, 1 read (42 chunks, 61.3M) · templates: 9 from values, 2 from siblings, 1 from rules
https://shop.example.com
  GET    /api/cart                      212×  200·209 304·3   json  12 captures  4 screens
  PATCH  /api/cart/customer               9×  200·8 422·1     json   5 captures  /checkout
  GET    /api/customers/lookup ?email    31×  200             json   3 captures  /checkout
  GET    /api/orders/{orderId}           14×  200·13 404·1    json   5 captures  /orders/{orderId}
  POST   /graphql  SearchProducts        88×  200             json   7 captures  /search
  POST   /account/sign-in                 4×  302·3 200·1     form   4 captures  /account/sign-in
https://api.example.com  (serves no pages)
  POST   /v2/collect                    404×  204             text   background (beacon)
3 origins with static files only (--types all)

$ netcapture endpoint "GET /api/orders/{orderId}" --project acme-shop
GET https://shop.example.com/api/orders/{orderId} · 14 calls in 5 captures · from /orders/{orderId}
path
  {orderId}  integer  14/14   ← POST /api/orders 201 $.order.id (9/14) · ← GET /api/orders 200 $.items[].id (5/14)
headers
  X-CSRF-Token  14/14  ← GET /account html meta csrf-token (14/14)
200 application/json (13)
  $.order.id integer 13/13 · $.order.lines[] array 1–6 · $.order.coupon object|null 2/13 (optional)
404 application/json (1)
  $.error string
evidence 20260909-164200-checkout r31 r58 · 20260912-101500-guest-checkout r22

$ netcapture channels --project acme-shop
acme-shop · 3 channels in 9 captures
wss://shop.example.com/live            12 captures  opened by /checkout, /orders/{orderId}
  recv  event=cart.updated     211×  $.cart.id integer · $.cart.total number
  recv  event=order.status      40×  $.order.id integer · $.status string (4 values)
  send  type=subscribe          18×  $.channel string
https://shop.example.com/api/stream (SSE)  3 captures  opened by /orders/{orderId}
  recv  event=progress          96×  $.pct integer

$ netcapture screens --project blog
blog · 9 captures · 17 screens (14 from page HTML, 3 from snapshots) · 5 more linked but never visited
  GET /admin/posts               "Posts – Blog admin"     31 visits  form "Search" (q, status)  42 links
  GET /admin/posts/new           "New post – Blog admin"   4 visits  form → POST /admin/posts (post[title] post[body] post[cover]:file)
  GET /admin/posts/{id}/edit     "Edit post – Blog admin"  6 visits  form → PATCH /admin/posts/{id} via _method
  GET /posts/{slug}              "{…} – Blog" (17)        58 visits  form "Comment" (comment[body])

$ netcapture coverage --project blog
never visited    GET /admin/settings              link "Settings" on /admin (6 captures)
                 GET /admin/users/{id}            12 links on /admin/users, none followed
never submitted  POST /admin/posts/{id}/archive   form "Archive" on /admin/posts/{id}/edit (field: reason)
                 DELETE /admin/posts/{id}         link data-method=delete "Delete"  ⚠ destructive
partly           form "Search" on /admin/posts: field "status" never sent
never clicked    button "Export CSV" on /admin/posts (outline; no click recorded)
                 link "#" "Bulk edit" on /admin/posts (clickable anchor; no click recorded)
skipped 3 external, 2 mailto:, 1 logout
```

- `screen "<template>"` prints one screen's full join ([§12.4](#124-algorithms)):
  - forms and links;
  - visits;
  - representative snapshot and screenshot ids;
  - the endpoints and channels it calls;
  - the stylesheets, scripts and fonts it loads;
  - evidence.
- `coverage --resources` lists, per screen, the URLs that snapshots and CSS referenced but no capture stored, with the reason:
  - loaded before Start;
  - `_bodyUnavailable`;
  - too large;
  - a redirect without a target;
  - a lazy image that never loaded;
  - a source map that was referenced but never fetched.

### `export`

```
$ netcapture export 20260912-101500-blog-admin --project blog --format wacz
reading 4,212 requests in 31 chunks · 214 blobs (96.1M)
wrote 20260912-101500-blog-admin.wacz (71.4M)
  pages      148 top-level documents with a stored body
  responses  4,018 with bodies (52 revalidated 304s written as 200) · 31 redirects · 6 WebSocket channels (provisional records)
  skipped    145 (failed 41 · preflight 88 · too large 2 · data:/blob: 14) → netcapture/skipped.jsonl
  extras     300 DOM snapshots (urn:netcapture:dom) · 148 thumbnails
  secrets    secret headers removed and request bodies masked; storage and log events left out (--events all to include);
             response bodies and URLs may still contain tokens
replayable offline in ReplayWeb.page; only the Full site preset records every subresource body

$ netcapture export --project acme-shop --format openapi --origin shop.example.com --out acme-shop.openapi.json
wrote acme-shop.openapi.json (OpenAPI 3.1.0 · 31 paths · 38 operations · examples: none)

$ netcapture export --project blog --format bundle --out blog-bundle
wrote blog-bundle/ · 17 screens · 2 OpenAPI documents · 3 channels · 412 assets (38.2M) · coverage.json
```

Flags:
- `--format wacz|openapi|bundle`;
- `--out <file|dir>` (`-` writes a WACZ to stdout using data descriptors);
- `--secrets strip|keep` (default `strip`);
- `--events network|all` (WACZ only; default `network`: actions, outlines, snapshots and screenshots, without storage and log events);
- `--examples none|masked` (default `none`);
- `--file <path.har>` to export a local HAR.

### `gc` and `cache`

```
$ netcapture gc --project blog --dry-run
blobs/blog: 1,212 blobs (301.4M) · 88 unreferenced for more than 24h (41.0M) would be removed
$ netcapture gc --project blog
swept blobs/blog: removed 88 (41.0M) · kept 1,124 (260.4M)
$ netcapture gc --project blog
not swept: blog was written during the sweep (it may be recording); retry in 10 min
$ netcapture gc --list
blog          1,124 blobs  260.4M
old-project      40 blobs   12.0M  (no captures)
$ netcapture cache --clear blog
removed cached digests for blog (27 captures, 18.2M)
```

The USAGE block, the command regex and the dispatch table are updated. docs/cli.md gains a "Reading a capture" section that replaces "Working with large captures". It covers:
- the order to read in: `timeline` → `fields` / `outline` / `event` → `entry`, and never `get`;
- masked markers;
- link labels;
- prompt-injection hygiene.

---

## 10. Web UI

### 10.1 Hardening (its own PR, before any captured content is shown)

- **`next.config.mjs` `headers()`.** For app pages:
  - `Content-Security-Policy: frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self' <view origin if configured>; img-src 'self' blob: data:` (`script-src` stays at Next's defaults);
  - `X-Content-Type-Options: nosniff`;
  - `Referrer-Policy: no-referrer`.
- `RESPONSE_HEADERS` gains `nosniff`.
- `apiFetch` merges caller headers instead of replacing them (browser.tsx:123).

The UI's own tab is never recorded by the extension ([§4.2](#42-cdp-use-per-session)).

### 10.2 Capture view

**Tabs.** The view state becomes `{kind: 'capture', tab: 'timeline' | 'requests' | 'snapshots'}`. It opens on Timeline when the metadata has a policy with actions on, or `events > 0`. Older captures open on Requests, exactly as today.

**Header card.** Shows the policy line.

**Requests tab:**
- gains an `op` column and a "blob" badge on bodies;
- body previews use `view=entry&blobs=refs`, then `view=blob` only for bodies of at most 2 MB, with a Download button for larger ones;
- live-channel segments are shown as one channel row.

**Timeline tab:**
- imports `cli/timeline.mjs` (with its `.d.mts`), so ordering, nesting and labels match the CLI exactly;
- navigations act as dividers;
- action rows read like the CLI's, with nested requests, value carries, "+N background", `gap` warnings and highlighted `mark` rows;
- filters for kind, API or all requests, and text;
- Refresh using `after`.

**Event panel:**
- the descriptor as a table;
- the value or masked marker;
- requests after the action, with their labels;
- "Value sent in";
- the nearest outline, as preformatted text from the CLI renderer;
- the nearest snapshot and screenshot.

**Screenshots:**
1. Fetched through `apiFetch` with the secret header.
2. Typed by the client as `image/webp`, never from the response header.
3. Shown with `<img src="blob:…">`, revoked on unmount.

**Snapshots tab.** Lists snapshot events. Each has **Download folder**, built by the same code as `netcapture snapshot --out`, and **View** once [§10.3](#103-safe-snapshot-viewer-last-step-of-13) ships.

**Rendering.** Every string from a capture goes through React text nodes. There is no `dangerouslySetInnerHTML`.

### 10.3 Safe snapshot viewer (last step of 1.3)

**Token:**
1. The UI calls `GET /view-token?project=&id=&seq=&event=` with the secret header; `seq` comes from the event row.
2. The token is `base64url(project|id|seq|eventId|exp) "." base64url(HMAC-SHA-256(K, payload)[0..16])`, where `K = HKDF(secret, "netcapture-view")`.
3. It expires after 15 minutes. It is read-only and scoped to **one snapshot event**.
4. Rotating the secret revokes every token. A token never contains the secret.

**Frame:** `<iframe sandbox="" allow="" referrerpolicy="no-referrer" src="/view/<token>/s/<hex>#nc-scroll">`, scaled to the recorded viewport, with a frame switcher.

**Routes** (Next app only). The first request for a token reads that one events file (`events/{seq}.json`) and caches the event in instance memory. Every route then resolves through that event alone, without searching the capture:
- `s/<hex>`: a digest named as the event's `doc` or one of its `frames` docs.
- `b/<hex>.<ext>`: a digest named in the event's `parts`.
- `w/<scheme>/<host><path>`: looked up in the event's `resources` map. A real `?query` on the request is treated exactly like a `%3F`-encoded one.
  - Stylesheet bodies are served with root-relative and absolute `url()` and `@import` rewritten into `w/`, by `cli/lib/css-urls.mjs`.
  - Only stylesheet, image, font and media types are in the map, so a leaked token cannot read API bodies, documents or scripts.

A request outside the event's lists is 404. Each response costs one blob read, which the CDN caches.

**Headers on every `/view` response:**
- `Content-Security-Policy: sandbox; default-src 'none'; img-src <origin>/view/<token>/ data:; style-src <origin>/view/<token>/ 'unsafe-inline'; font-src <origin>/view/<token>/ data:; media-src <origin>/view/<token>/; frame-src <origin>/view/<token>/; form-action 'none'; base-uri 'none'`. There is no `frame-ancestors`: a sandboxed parent has an opaque origin that matches no source, so the directive would block every stitched child frame. The responses are static, scriptless and token-gated, so framing them gains an attacker nothing.
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `Access-Control-Allow-Origin: *`, because fonts load as CORS requests from `Origin: null`
- `X-DNS-Prefetch-Control: off`
- `Cache-Control: private, max-age=900, immutable`, because every response is addressed by digest
- deliberately no `Cross-Origin-Resource-Policy: same-origin`, which would break images and CSS

**Why this is safe without a separate origin:**
- Captured content runs in an opaque origin with scripting disabled, by both the iframe attribute and the CSP header.
- Links were moved out of `href` and forms are blocked.
- `<meta refresh>` was removed.
- netcapture uses no cookies, and the secret in `sessionStorage` cannot be reached from an opaque origin.

An optional `NETCAPTURE_VIEW_ORIGIN` serves `/view` from a second hostname, as defence in depth. The extension never records that origin either.

**Known viewer gaps** (in docs/events.md):
- external SVG sprites (`<use href=…>`) are refused in an opaque origin;
- inner scroll positions;
- `:hover` and `:focus`;
- the top layer for modals and popovers shown by script;
- fonts registered through the FontFace API;
- lazy images that never loaded;
- collapsed long runs.

### 10.4 Later (optional)

A project reports page (endpoints, channels, screens, coverage), computed in the app by the same `cli/inventory` modules. Any cache goes under a separate `derived/` root, never under `captures/`, and is not part of the protocol.

---

## 11. WACZ export

### 11.1 Where it runs

The CLI writes the WACZ, in `cli/wacz.mjs`, using only `node:zlib`, `node:crypto` and `node:fs`. It reads its sources in this order of preference:
1. `view=chunks` / `view=chunk`, plus `view=blob` streamed per digest;
2. the streamed HAR download through the incremental splitter, on servers without chunk views;
3. a local `.har` file.

It needs no server work, so it works against any v1 server. A server-side export can come later as an advertised view, using the same module in streaming mode.

### 11.2 Package (WACZ 1.1.1, not the 1.2.0 draft)

```
datapackage.json          profile "data-package", wacz_version "1.1.1", title, created, software,
                          mainPageUrl, mainPageDate, "netcapture": {captureId, project, policy},
                          resources [{name, path, hash "sha256:<hex>", bytes}] for every file
datapackage-digest.json   {path: "datapackage.json", hash}
archive/data.warc.gz      one gzip member per record
indexes/index.cdx         plain, under 2,048 lines; otherwise index.cdx.gz (1,024-line gzip blocks) + index.idx with a !meta line
pages/pages.jsonl         header line, then one line per page
netcapture/capture.json   metadata and policy
netcapture/events.jsonl   the capture's events, filtered by --events (blob refs kept as refs)
netcapture/skipped.jsonl  every excluded entry with its reason
```

- Resource names are lowercase and unique.
- No sidecar may end in `.cdx`, `.cdxj` or `.idx`: wabac loads any such file as an index.
- The 1.2.0 `profile: "wacz"` is rejected by current ReplayWeb.page.

### 11.3 ZIP writer

- **Compression.** STORED only: `archive/` and `*.cdx.gz` must be STORED, and already-compressed content is never deflated again.
- **Local headers** are patched by positional write after each entry.
- **ZIP64.** A zip64 extra field is always reserved on `archive/` entries, because it cannot be added afterwards. The zip64 EOCD record and locator are written only when needed.
- **Data descriptors** (bit 3) only for `--out -`.
- **CRC-32** comes from a lookup table, because `zlib.crc32` is missing before Node 22.2.

### 11.4 Record mapping

Every entry first goes through `cli/lib/normalise.mjs`:
- a `304` with a stored body becomes a `200`;
- live-channel segments are concatenated by `_requestId`.

| HAR entry | WARC/1.1 |
|---|---|
| http(s) with status > 0 and a full body, or a status that has no body by definition (1xx, 204, 205, 3xx including `_redirect` hops, HEAD) | `response`, then `request`: same `WARC-Target-URI` (fragment removed), same millisecond `WARC-Date`, linked by `WARC-Concurrent-To`. Extra fields: `WARC-Protocol` (from `response.protocol`), `WARC-IP-Address` (without IPv6 brackets), `WARC-Page-ID` (pageref), `WARC-Resource-Type` (`_resourceType`), and `WARC-Identified-Payload-Type` when Chrome's MIME type differs from the header. A revalidated 304 carries `WARC-JSON-Metadata: {"origStatus":304}`. |
| Full-range 206 | Written as 200 |
| `_bodySkipped`, `_bodyUnavailable`, no body although size > 0, `_error` or status 0, 304 without a body, OPTIONS preflight, partial 206, `data:` / `blob:` / extension URLs, EventSource, Ping | Excluded and listed in `skipped.jsonl` with the reason. A bodiless 200 is never written: replay tools ignore `WARC-Truncated`, so an empty script would silently break the page. |
| WebSocket | A `resource` record at the `wss://` URL, `Content-Type: application/jsonl; format="cdp"`, with one `{ts, type, opcode, payloadData}` line per frame across all segments and truncated frames flagged. Provisional (IIPC proposal #115). Plus an http(s) handshake request/response pair with `WARC-Truncated: payloadNotAvailable`. |
| Screenshot | A `resource` at `urn:thumbnail:<page url>`, `image/webp`. ReplayWeb.page shows it in the page list. |
| DOM snapshot | A `resource` at `urn:netcapture:dom:<page url>`, `text/html`, with the `../w/` prefix removed so URLs are absolute again. Its visible text goes into the page's `text` field, and the header line says `"hasText": true`. No synthetic http URLs are minted. |

Every record:
- carries `sha256:<hex>` payload and block digests;
- has a deterministic `<urn:uuid:…>` record id, derived from the capture id and the entry index, so exports are reproducible;
- is its own gzip member, with the gzip level chosen by MIME type.

Repeated identical payloads are written in full; `revisit` records are not used.

### 11.5 Header and payload normalisation

- **Text bodies** are encoded as UTF-8, and `charset=utf-8` is set or replaced in Content-Type, because Chrome already decoded them from their original charset.
- **Base64 bodies** are decoded.
- **Content-Type** comes from the header, or from `content.mimeType` when the header is absent (revalidated responses).
- **Response headers:**
  - `:`-pseudo-headers and `[redacted]` values are dropped;
  - Content-Encoding and Transfer-Encoding become `x-orig-content-encoding` and `x-orig-transfer-encoding`;
  - Content-Length is set to the payload length;
  - non-ASCII values are percent-encoded, and CR/LF is stripped.
- **Status line.** Always `HTTP/1.1 <code> <reason>`, with a reason phrase even for HTTP/2.
- **Request records:**
  - the request line uses the URL exactly as recorded;
  - Host comes from `:authority` or the URL;
  - the post body (base64-decoded when `_encoding` is set) is the block.

### 11.6 Lookup keys for non-GET requests

These reproduce warcio.js `postToGetUrl`, which is what ReplayWeb.page computes at lookup time:
- **Content type.** The match is exact and case-sensitive on the part before `;`.
  - `x-www-form-urlencoded`: the raw text.
  - `application/json`: leaves flattened through URLSearchParams, with `key.N_` for duplicates and empty strings dropped.
  - `text/plain`: parsed as JSON; invalid JSON gives an empty query.
  - `multipart/form-data`: simple fields only.
  - Anything else, including `+json` types: `__wb_post_data=` plus base64.
- **Key.** `?__wb_method=METHOD&…` is appended, the result goes through `decodeURI`, then `getSurt`.
- **CDXJ JSON** gains `method` and `requestBody` (the decoded form).
- **Golden vectors.** The behaviour is pinned by vectors generated once from warcio.js 2.4.x and wabac.js 2.27.x.
- **Documented limits.** ReplayWeb.page matches only POST and PUT this way, so PATCH and DELETE responses fall back to fuzzy or GET matches. Exact matching is best-effort; fuzzy matching usually rescues it.

### 11.7 Index

- **Line format.** `urlkey timestamp {json}`. The urlkey follows warcio.js `getSurt`: lower-cased, `www\d*.` removed, host reversed, query arguments sorted, spaces percent-encoded. The timestamp has 17 digits (milliseconds).
- **JSON fields:** `url`, `digest` (`sha256:<hex>`), `mime`, `filename`, `offset`, `length`, `status`.
- **Sorting.** Lines are sorted bytewise (LC_ALL=C).
- **Same millisecond.** Two captures of one URL in the same millisecond collapse in wabac. That is accepted and documented.

### 11.8 Pages

The first line of `pages.jsonl` is `{"format": "json-pages-1.0", "id": "pages", "title": "All Pages", "hasText": <bool>}`. Without it, wabac silently drops the first page.

After it comes one line per top-level document load whose GET 200 document is in the archive: `{id, url, ts, title, favIconUrl, text}`, where `ts` is the response record's `WARC-Date`. Not listed:
- same-document routes;
- documents loaded by POST.

### 11.9 Size and time

- The output streams, so memory stays bounded by the largest single body.
- A Full-site hour exports to roughly 40–120 MB ([§13](#13-performance-and-size-budgets)).
- The export runs on the client, so no serverless time limit applies.

### 11.10 Secrets

**Default (`--secrets strip --events network`).** The export:
- drops the Cookie, Set-Cookie, Authorization, Proxy-Authorization, X-API-Key, X-Auth-Token, X-CSRF-Token and `x-netcapture-secret` headers;
- re-applies the network masker to request bodies;
- keeps snapshots as recorded (already masked);
- leaves storage and log events out of `events.jsonl`, because storage baselines routinely hold bearer and refresh tokens.

**Summary wording.** The export summary says what was removed, and that response bodies and URLs may still contain tokens. A WACZ exported with `--secrets keep` or `--events all` is labelled a credential.

**Opening exports.** Users are told to open WACZ files in ReplayWeb.page: the website loads files client-side, or they can use the desktop app. netcapture never embeds ReplayWeb.page in its own UI, because replayed scripts would then run in the origin that holds the secret.

### 11.11 Replay limits (docs/export.md)

- Live WebSocket and server-push updates do not replay: the replay layer stubs WebSocket.
- Same-document routes are not standalone pages.
- Documents loaded by POST cannot be opened from the page list.
- Missing subresources produce typed 404 responses, with no live fallback.
- Only Full site records every subresource body. Network-only captures replay without fonts, images and large bundles.

### 11.12 Validation

- **Unit tests:**
  - CRC-32 vectors;
  - ZIP readback (`unzip -t` in CI);
  - each CDXJ offset/length slice gunzips to one complete record;
  - digests;
  - POST-key golden vectors;
  - 304 normalisation;
  - segment concatenation.
- **External validators**, in a non-blocking CI job ([§19](#19-decisions)):
  - `wacz validate` (py-wacz, MIT);
  - `warcio check` (Apache-2.0);
  - a ReplayWeb.page load in the browser test job.
- **Licensing.** No AGPL or GPL code is ever vendored. Those tools are used only as external validators.

---

## 12. Project reports

### 12.1 Where they are computed

Reports run in the CLI, in dependency-free modules under `cli/inventory/*.mjs` that the web UI can import later.

**Rejected:**
- A server-side `view=inventory`. Every third-party server would have to carry the heuristics, a first build over a large project exceeds one 300 s function, and caching the result would cost Blob advanced operations.
- Digests computed at ingest. They freeze heuristics at record time and cost an extra put per chunk.

### 12.2 Reading and cache

**Reading.** The CLI uses `view=chunks` / `view=chunk` when they are advertised. Otherwise it streams the HAR through an incremental splitter of about 80 lines. The splitter tracks depth, strings and escapes, and parses one `log.entries[*]` or `log.pages[*]` element at a time. The same splitter reads local HAR files.

Chunk views return entry references unrehydrated ([§7.7](#77-chunk-views-views-chunks-chunk-no-feature)). Until the reader follows them itself ([step 19](#162-steps)), it reads an entry whose `response.content` or `request.postData` has a `_blob` and no `text` again with `view=entry&n=`, which rehydrates. `n` is the entry's position across the chunks in seq order, which verify checks is the order of `view=index`.

**Cache location.** `$XDG_CACHE_HOME/netcapture/<sha256(serverURL)[0..12]>/<project>/<captureId>/`, with directories 0700 and files 0600. The secret is never part of a path.

**What is cached:**
- **Chunk digests** under `chunks/000004.json`, keyed by `(seq, bytes, eventsBytes)`. Only new or changed seqs are fetched. Within a capture, digests are built in seq order (value flows need earlier responses, [§12.4](#124-algorithms)), and a changed seq re-digests the seqs after it.
- **Finished captures** are collapsed into `capture.json`, keyed by `(status, entries, chunks, bytes, algorithm version)`. These all come from the listing, so a project re-run issues only listing calls.
- **A URL-to-digest map** per capture, used for cross-capture snapshot fallback ([§9](#9-cli)).

**Body reads** follow `_blob` references only for JSON, HTML, XML, form and plain-text bodies within `--max-body` (default 5 MB). They never follow them for scripts, CSS, fonts or images, except to read the last 1 KB of scripts and stylesheets for source-map references. Facts derived from a blob are cached by digest and shared across captures.

**Limits:**
- Fetch concurrency is at most 4, with backoff (Vercel Hobby allows 20 simple operations per second).
- Deleted captures drop out because the merge follows the listing. `rm` and `cache --clear` prune the cache.

### 12.3 Digests (facts only, masked)

A chunk digest stores:
- **Skeleton keys**: method + origin + path segments, with the segments the classifier is sure of already replaced;
- **Discriminators**: `_operation`, `_methodOverride`;
- **Counts** by status (after 304 normalisation), MIME type and resource type;
- **Parameter statistics**;
- **Mergeable JSON shapes**;
- **Per-document facts**: title, forms, links, clickable controls and URL attributes;
- **Channel facts**: discriminator, direction, shape;
- **Flow facts**: source endpoint template and source path for each matched request leaf, never the values;
- **Screen references** (pageref, top-level document template, events);
- **Evidence**: the first 3 and the last `(capture, n)`.

**Masking at digest time.** Values under class A key words, JWT-like strings, long base64 or hex tokens, and card numbers are masked. Cookie and Authorization values are never kept, only their names. Examples are clipped to 80 characters, with at most 3 per leaf.

### 12.4 Algorithms

**Path templating, in three layers:**
1. **Value shape.** These segments are parameters:
   - integers;
   - UUIDs of any version, including v7;
   - ULIDs;
   - 24-hex ObjectIds;
   - hex of at least 16 characters mixing digits and letters;
   - ISO dates and date-times;
   - prefixed ids (`INV-00123`, `cus_…`);
   - mixed-class tokens of at least 20 characters.

   Integers over 15 digits are typed as int64 strings. Hashed static file names are classed as assets.
2. **Sibling evidence.** At least 3 literal siblings in the same origin and method tree merge into one parameter when all of these hold:
   - at least two thirds of them look value-like;
   - none is reserved (new, edit, create, search, settings, export, me, all, count, bulk, api, `vN`);
   - their subtrees agree: JSON key sets have a Jaccard similarity of at least 0.6, or the documents share a title skeleton or form-field set.
3. **Rules** (`--rules <file>`):
   ```
   path /posts/{slug}
   literal /posts/archive
   split POST /rpc by body:$.method
   route /index.php by query:page
   ignore origin metrics.example.com
   attr data-bs-target opens #id
   ```

**Hash routes.** A fragment that starts with `/` or `!/` is a route. It is templated like a path and becomes part of the screen key, the timeline route rows and coverage targets. Other fragments are in-page anchors.

**Naming and collisions:**
- Parameters are named `{<singular parent>Id}`, `{slug}`, `{date}` or `{token}`.
- A concrete path wins over a template.
- `/posts/{id}` and `/posts/{slug}` merge into one parameter with a union type.
- A "template changed" note is printed when new data turns a literal into a parameter.

**Parameters** are collected from:
- query strings (repeats become arrays; brackets stay literal);
- urlencoded bodies (`text`, else `params`);
- multipart part names, file names and types;
- JSON leaves `$.a.b[]`;
- non-standard request header names;
- cookie names.

Each parameter records its type and format, `seen k/n`, its distinct count, and masked examples.

**Data flows** (response → later request). Within one capture, in memory only, each request leaf is compared against values from earlier responses (at most 30 minutes before). Only values of at least 6 characters, or integers of at least 4 digits, are compared; booleans and common constants are excluded. The candidate sources are:
- JSON leaves;
- Location headers;
- Set-Cookie values (compared in memory, recorded by cookie name only);
- HTML hidden inputs and `<meta>` tags.

The most frequent source per parameter is reported with its ratio, for example `{orderId} ← POST /api/orders 201 $.order.id (9/14)` or `X-CSRF-Token ← GET /account html meta csrf-token`. Only templates and paths are cached.

**Shapes:**
- A mergeable union per node, with presence counts.
- "Required" means present in every observed call.
- Enums follow quicktype's rule: at least 10 values and fewer than √n distinct ones.
- Maps: numeric, uuid or hex keys, or at least 20 same-shaped keys.
- Tagged unions are recognised by low-cardinality `type` / `kind` / `__typename` / `event` keys.
- Caps: depth 12, 200 properties per object, 1,000 items per array, 5 MB parsed per body.
- XSSI prefixes are stripped, JSONP is unwrapped, JSON is sniffed whatever the declared MIME type, and NDJSON is parsed per line.
- Revalidated 304 bodies count under 200.
- A body that was not stored counts as "body not seen", never as empty.

**Channels.** Channels are keyed by origin, URL template and discriminator. The discriminator is a JSON `event`, `type`, `op` or `channel` field, or a known framing prefix from the conventions table. For each key the report gives:
- direction counts;
- first and last seen;
- merged shapes from the shape module;
- the screens that opened the channel;
- masked samples.

Segments are concatenated by `_requestId` first.

**HTML extraction** uses a linear, hand-written tokenizer with no regex backtracking. It reads documents, partials and DOM snapshots. A document carrying `<meta name="nc-snapshot">` is read through `data-nc-href`, `data-nc-action` and `data-nc-formaction`, so screens derived from a snapshot equal those derived from the same page's HTML body. It extracts:
- the title, h1 and `<base>`;
- forms: action, method, enctype, `form=` owners;
- the submitters' `formaction` / `formmethod` / `formenctype`;
- fields: name, type, required, options (at most 20), accept, `_method`;
- CSRF and viewstate fields, by name only;
- links: href, text (at most 60), rel, download;
- clickable controls: `<a href="#">`, `#!` and `javascript:` anchors, elements with `onclick`, and elements with `role=button`;
- framework conventions from `cli/inventory/conventions.json`, a data table that rules files can extend. It ships entries for `data-method` / `data-remote`, `hx-*`, `data-turbo-method`, `data-bs-toggle` / `data-bs-target`, `data-toggle` / `data-target`, `x-on:` / `@click`, `wire:click`, Stimulus `data-action` and `ng-click` / `ng-href`;
- a generic `url-attribute {element, attr, template}` fact for any attribute on a non-link element whose value is a same-origin path or an absolute http(s) URL;
- inert forms inside `<template>`.

Caps are 5 MB and 20,000 tags per body.

**Screens:**
- Keyed by origin plus the template of the top-level document URL, including hash routes.
- Query-routing parameters join the key when they appear on at least 80% of visits, take 12 or fewer values, and map to distinct titles or forms. A `route` rule can also declare them.
- With events, same-document navigations split single-page-app routes, and outlines and snapshots supply forms and buttons.
- Endpoints map to screens through pageref and route windows. A form POST belongs to the screen it was sent from.

**Per-screen join** (`screen` and the bundle):
- forms, links and clickable controls;
- visits;
- representative snapshot and screenshot ids (the latest per capture);
- the endpoints and channels it calls;
- the stylesheets, scripts and fonts it loads, with any source-map URLs they reference;
- evidence.

**Coverage:**
- **Never visited:** a link whose target template matches no visited document or requested GET endpoint. Query values are ignored and query names kept.
- **Never submitted:** a form whose method and action template were never requested.
- **Partly:** a form with fields never sent.
- **Never clicked:** a button or clickable anchor with no matching click event, matched by screen template, role and templated name. This needs events, and the report says so when there are none.
- **Excluded:** external origins, `mailto:` and `tel:`. Downloads are listed separately.
- **Flagged, never suggested:** logout and destructive targets (`data-method=delete`; paths containing logout, sign-out, delete, destroy or remove).
- **`--resources`:** referenced URLs with no stored body anywhere in the project, with the reason ([§9](#9-cli)).

### 12.5 Outputs

- **Text,** as in [§9](#9-cli).
- **JSON** (`netcapture-inventory/1`): a documented, stable, deterministic format, with sorted keys, stable parameter names and a stable choice of evidence.
- **OpenAPI 3.1.0**, one document per origin:
  - `type` arrays for unions;
  - `x-netcapture` on operations: calls, captures, screens, flows, evidence, presence;
  - form bodies as `application/x-www-form-urlencoded` or `multipart/form-data`, with fields known only from markup marked `x-netcapture-source: form`;
  - redirects described as Location headers;
  - GraphQL and RPC variants under `x-netcapture-operations`;
  - `securitySchemes` inferred from names only;
  - examples `none` by default.
- **Bundle** (`export --format bundle --out dir`):
  - one folder per screen: a snapshot folder export, a screenshot, `outline.txt` and `endpoints.json`;
  - at the top level:
    - `openapi-<origin>.json`;
    - `channels.json`;
    - `coverage.json`;
    - `scripts/` and `styles/` named by sanitised URL path;
    - `assets/` by digest, with `urls.json`.
- **Later:** OpenAPI 3.2 `itemSchema` for SSE, and AsyncAPI 3.x for WebSocket channels.

### 12.6 Cost

| Case | Cost |
|---|---|
| First build: 40 captures, 2.4 GB, about 1,600 chunks on Blob | About 1,600 simple operations, about 40 lists and 2.4 GB transferred (about $0.12 at the iad1 rate). Bounded by bandwidth. Gzip at rest makes stored chunks smaller, but reads still transfer the decompressed form through the function. |
| Later runs | Listing calls only |
| A new or recording capture | Its new seqs only |
| Hobby | The cache is mandatory. One uncached pass over a 900 MB project uses about 9% of the monthly transfer and about 6% of the simple operations. |

---

## 13. Performance and size budgets

These are targets. Each is measured on the fixture sites ([§14.5](#145-fixture-sites-and-real-chrome-end-to-end)) before release, and the measured numbers go into docs/extension.md. Synthetic measurements taken while preparing this design, on a fast Mac in headless Chrome 155:
- The snapshot serializer took 67–117 ms and produced 1.2 MB at 43k elements, and 0.31–0.66 s and 5.4 MB at 211k elements.
- Re-serialising the CSSOM took 30–38 ms at 10k rules and 93–100 ms at 30k rules. Hence the sheet cache.
- Canvas PNG encoding took 20–580 ms. Hence asynchronous WebP encoding after the walk.
- A direct CDP WebP screenshot is about 55 KB at 1280×713.

### 13.1 Per-event and per-object budgets

| Area | Budget |
|---|---|
| Agent size | About 75 KB unminified across 5 files |
| Input listener | O(1). Descriptor under 1 ms (12-level walk; name text read stops at 160 characters). |
| Settle observer | Only for at most 3 s after a trigger |
| Outline | At most 20,000 elements walked, 2,000 nodes kept, 256 KB, 30 ms, idle-scheduled. Typically 10–40 KB (2–6 KB gzipped). |
| Snapshot | At most 250 ms main thread including sheet serialization, 100,000 elements and 8 MB per frame, 8 frames. Canvas encoding is asynchronous, with at most 16 MP. Typically 50–400 KB of HTML after hoisting sheets over 16 KB. |
| Screenshot | 40–70 KB WebP; 3 s timeout |
| Event | 200–600 B typical; at most 16 KB (outline and snapshot at most 256 KB) |
| Value linking in the worker | At most 5,000 leaves per entry and 1 MB parsed; rings bounded ([§5.4](#54-value-links)) |
| Bodies in flight in the worker | At most 128 MiB in total, including hashing |

### 13.2 One hour of active use, by preset

**Reference walkthrough A** (server-rendered site):
- one tab;
- about 150 document loads and 40 same-document routes;
- 600 clicks and 300 field commits;
- about 4,000 requests;
- web fonts and one long-lived WebSocket.

**Reference walkthrough B** (client-rendered single-page app):
- 5 document loads and about 200 routes;
- about 3,000 requests;
- a DOM of up to 40k elements;
- an SSE stream.

Budgets are set from both. The figures below are for A; B is measured in CI before they are fixed. Stored sizes assume the app's gzip at rest. Ranges cover lighter and heavier pages.

| | Network only | Light | Standard | Full site |
|---|---|---|---|---|
| Events | 0 | 1,500–3,000 (+ about 300 links) | + about 250 outlines | + about 300 snapshots, 300 screenshots, about 300 log/storage |
| Main thread per hour | 0 | Under 1 s | + 2–8 s (outlines) | + 6–30 s (snapshots, spread out) |
| Stored, first hour | 8–20 MB | +0.3–0.6 MB | +1–3 MB | 50–150 MB (entries 10–30; body blobs 8–25; snapshot documents and sheets 6–25; assets 10–45; screenshots 12–20) |
| Stored, a repeat hour of the same site | Same | Same | Same | 35–100 MB (bodies and assets dedupe per project) |
| Upload (gzip) | 4–10 MB | +0.2 MB | +1–2 MB | 40–120 MB |
| Server objects | About 40 chunks + 40 pages | + up to 40 events files | Same | + about 60 refs files + 900–1,300 blobs (first hour) |
| Vercel Blob advanced ops (put, copy, list) | About 90 | About 130 | About 140 | About 1,200–1,500 first hour; 800–1,000 repeat |
| Vercel Blob simple ops (head) | — | — | — | About 300–600 (`have` for bodies and assets) |
| WACZ export size | 10–30 MB | Same | Same | 40–120 MB |

### 13.3 Vercel Blob cost

**Pro** (list prices: $5 per 1M advanced operations, $0.40 per 1M simple, $0.023 per GB-month):
- a Full-site hour costs about $0.008 in operations, plus about $0.003 per month of storage;
- so a Full-site hour costs under 2 cents in total.

Blob data transfer applies to reads. The pricing page and the docs disagree on whether Pro includes it ("flat-rate CDN" against $0.05/GB regional); docs/self-hosting.md will point operators to their own usage page rather than quote a number until this is settled.

**Hobby** (2,000 advanced operations, 10,000 simple operations, 1 GB storage and 10 GB transfer a month, with a hard 30-day lockout of the whole store on overrun):
- Network only: about 20 hours a month;
- Standard: about 14 hours a month;
- Full site, with blobs off (the Vercel default; no snapshots or screenshots, bodies capped to about 3–4 MB): about 12 hours;
- Full site, with blobs enabled: about 1.5 hours.

That is why blobs are opt-in on Vercel. docs/self-hosting.md recommends Pro or filesystem storage for Full site, and the popup shows the hourly estimate.

### 13.4 Reading costs (Vercel Blob)

| Read | Cost |
|---|---|
| Popup open | One project listing: list ops ≈ objects under `captures/` / 1,000. The popup caches the result for 10 minutes. |
| Capture list (UI, CLI `list`) | The same listing |
| `index`, `search`, `timeline` | One list plus one read per chunk (simple op plus transfer); `timeline` also reads events files |
| `search` with `blobs=on` | Plus up to 200 blob reads (CDN-cached after the first) |
| `view=entry` | Reads chunks up to the entry's seq, plus its blobs |
| Download (`get`) | All chunks, pages and events, plus every entry blob |
| Snapshot view (UI) | One events-file read per token, plus one blob read per resource. Repeat views are CDN hits. |
| CLI reports | First run: all chunks. Later runs: listing only. |
| `gc` / `view=blobs` | Two project listings, every refs file, and a listing of `blobs/{p}/` |

### 13.5 Local limits

- `unlimitedStorage` (no install warning) lets the IndexedDB blob queue hold up to 1 GiB.
- Events use per-kind caps ([§4.11](#411-throttles-and-caps)).
- With uploads off, Full site stores everything locally; the popup shows the local size and warns above 2 GiB.

---

## 14. Testing

### 14.1 Extension unit tests (plain `node:assert`, run by the root `npm test`)

Check bodies are synchronous, as in 1.0.1: `check()` reports a body that returns a promise as a FAIL, "check bodies must be synchronous; await the events before check()". A test awaits its events and any other asynchronous work first, then checks what they left. The new asynchronous cases below, such as a never-resolving command still letting Stop finish and two-phase Stop in `page.test.mjs`, are written that way.

| File | Covers |
|---|---|
| `policy.test.mjs` | Preset resolution; `matchPreset`; migration from legacy keys; the legacy mirror is always `min(cap, 2,000,000)` and never null; the body ceiling with and without blobs, per `maxChunkBytes`; page-site matching; the 4 KB policy clip |
| `capture.test.mjs` (additions) | `_requestId`, `_loaderId`, `_target`; prerender tagging; `_operation` vectors (GraphQL name, inline name, batches, persisted queries; JSON-RPC); `_methodOverride`; WebSocket handshake entry, segments by time, size and count, epoch frame times, `_truncated` with no appended text; SSE segments; `postData._encoding`; the TEXTUAL fix; 304 bodies kept; baseline pages; page titles |
| `mask.test.mjs` | Through `node:vm`: sticky password; autocomplete token lists; word splitting (`passwordConfirm` masked; `footprint` and `boardingPass` documented); header names (`X-OTP`); card rule with brands, Luhn and ID-key exclusions; grouped cards in text; live-value rule using latest and committed values only, whole-leaf in parsed bodies, bounded substrings in text, nothing under 4 characters; composite one-time-code fields; Basic re-encoding; `maskUrl` on every URL-bearing field, including `:path` and `_initiator.url`; GraphQL variables and inline arguments; XML; nested JSON in a string; **splicing leaves untouched bytes identical** (int64, `1.50`, `%20` vs `+`); the 1 MB parse cap; the binary `whole` fallback; `bodySize` and Content-Length rewrite; the `_masked` list; marker shapes |
| `links.test.mjs` | Leaf extraction for every `at` form; each match kind; the short-value window; started-after; emission from either side; autosave before commit; typeahead prefix; WebSocket frame leaves on arrival; masked links carry no value; caps |
| `page.test.mjs` | CDP sequences replayed into PageRecorder: navigate with `req` by loaderId; same-document `type`; `cause`; back-forward; prerender produces nothing until activation, then `how: prerender`; dialogs; tabs; ids unique across two instances; disarm on `canceled_by_user` and on leaving page sites; messages from detached tabs dropped; tabs and frames on the view origin let go, as 1.0.1's background.test.mjs checks for the server origin; a never-resolving command still lets Stop finish; two-phase Stop |
| `activity.test.mjs` | Log replay filter and network dedupe; DOMStorage baseline, coalescing, masking and dedupe; IndexedDB schema events |
| `snapshots.test.mjs` | Stitching by frame path; resource map from the assets map with redirect hops and 304 bodies; the 1,000-item cap and `missing` count; frame selection order |
| `blobs.test.mjs` | Serialized-size measurement; the `isWellFormed` inline rule; `have` skipped for screenshots and documents; the `refs`-echo repair re-pin |
| `batch.test.mjs` | Events-only batches; outline sizes; pins with events |

### 14.2 Browser tests (puppeteer-core job) for page code

`describe.js`, `outline.js` and `snapshot.js` are tested in headless Chrome against fixture pages, not against a hand-written DOM stub. The cases are:
- roles, name precedence and context;
- flat-tree traversal with open, closed and slotted content;
- list and table collapse;
- the snapshot removal list;
- link, action and formaction moves, with absolute data-nc URLs;
- the resource layout and the `%3F` query;
- `:defined` rewriting;
- `<` escaping in style text;
- the link-sheet rule-count rule and the sheet cache;
- long-run collapse;
- truncation by time;
- the canvas pixel cap;
- the scroll anchor;
- frame placeholders;
- the `pageIgnore` placeholder;
- masking bullets;
- the hoisting threshold;
- deterministic outlines for dedupe.

### 14.3 CLI and server tests

- **`cli/tests/timeline.test.mjs`:** ordering; skew; tab and frame isolation; polling demotion with `op`; background folding; segment concatenation; labels; quoting of hostile strings.
- **`cli/tests/inventory/*.test.mjs`:**
  - templating: uuid v7, int64, `/posts/new` against `/posts/{id}`, the id/slug merge;
  - hash routes;
  - sibling evidence;
  - rules and conventions;
  - parameters;
  - data flows;
  - channels;
  - shape merging with 304 bodies;
  - the HTML tokenizer on hostile input (`__proto__` keys, deep nesting, ReDoS-shaped input);
  - snapshot documents read through `data-nc-*`, with the same screens as from the HTML body;
  - coverage of clickable anchors and exclusions;
  - determinism.
- **`cli/tests/wacz.test.mjs`:** CRC-32 vectors; ZIP readback; zip64; record digests; CDXJ sort and keys; POST-key golden vectors; the pages header; skipped reasons; 304 as 200; secret stripping, including `x-netcapture-secret`; the `--events` filter.
- **`cli/tests/snapshot-folder.test.mjs`:**
  - the `r/` rewrite with query-string and extensionless assets;
  - the meta CSP in every document;
  - `--urls original`;
  - cross-capture fallback;
  - the folder loads with no network requests and correct styles, checked from `file://` and from a local HTTP server in the browser job.
- **Golden smoke test:**
  1. Start the reference server.
  2. Import `cli/tests/fixtures/acme-shop-page.har` and `blog-admin-full.har`. The second has `_events`, blob-sized bodies, snapshot assets and screenshot blobs.
  3. Diff the output of `timeline`, `events`, `event`, `fields`, `outline`, `snapshot`, `screenshot`, `endpoints`, `endpoint`, `channels`, `screens`, `screen`, `coverage` and `export` (all three formats) against golden files.
  4. Check that `get` round-trips.
- **`reference-server/tests/`:**
  - concurrent uploads of one digest;
  - write-hash-rename atomicity;
  - refs files replaced and removed with their chunk;
  - sweep abort on a write during the sweep;
  - dot-only project names on the blob ops and `view=blobs`, which never touch anything outside `blobs/` (1.0.1's `dot-names.test.mjs` covers the other routes);
  - gzip-at-rest data mixed with plain data.

### 14.4 Conformance and compatibility jobs

- **Conformance.** The [§7.11](#711-conformance-cliverifymjs) suite runs against the reference server, the app with filesystem storage and the Docker image. The Blob backend gets the documented pre-release `netcapture verify <preview-url> --assume blobs` run, with a capture of more than 12,000 entries.
- **Compatibility jobs against the real `v1.0.0` tag** (`git worktree add`):
  1. **Old server:** the v1.0.0 reference server with the new suite (feature sections skip; the v1 clarifications fail as expected and are reported separately), the new CLI (refusals and HAR-splitter fallbacks), and the new extension in the browser job (network upload plus local-hold notices).
  2. **Old suite:** v1.0.0 `cli/verify.mjs` against the new reference server and the app must pass.
  3. **Old CLI:** v1.0.0 `list`, `index`, `entry`, `search`, `get` and `import` against a new server holding a Full-site capture. The downloaded HAR must have entry bodies inline and be valid.
  4. **Old extension:** the v1.0.0 extension in the browser job against the new server.

### 14.5 Fixture sites and real-Chrome end-to-end

**Fixture sites.** `test/site/server.mjs` is dependency-free. It serves:
- `blog.example.test:8790`, `pay.example.test:8791`, `cdn.example.test:8792` and `app.example.test:8793`, through Chrome's `--host-resolver-rules="MAP *.example.test 127.0.0.1"`, which gives real cross-origin hostnames;
- one host over HTTP/2 with TLS (`node:http2`, with `--ignore-certificate-errors` in the test browser).

It includes a minimal RFC 6455 WebSocket server (about 80 lines) and an SSE endpoint.

| Area | Pages |
|---|---|
| Server-rendered blog admin | `/login` (POST form with a CSRF token and password); a GET-form login variant served over HTTP/2; `/admin` (navigation); `/admin/posts` (table of 500 rows, pagination links, GET search form); `/admin/posts/{id}/edit` (`_method=PATCH`, select, checkbox, textarea, multipart cover upload, autosave every 500 ms); a `data-method=delete` link; `<a href="#">` controls with delegated handlers; logout. A deterministic 5 MB `app.bundle.js`; a binary `font/woff2` body; images, including one behind a redirect and a font behind a redirect; assets with `?v=` query strings and an extensionless stylesheet URL; ETag'd assets for a second-visit (304) run. |
| Client-rendered SPA (`app.example.test`) | pushState routes and a hash-router section; large DOM views; a modal and tabs shown by toggling classes (no elements added); open and closed shadow DOM; slotted content; adopted stylesheets; `insertRule` into a linked sheet; canvas; a custom combobox with `role=option`; contenteditable; HTML5 and pointer drag-and-drop lists |
| API patterns | `/graphql` (operationName, inline names, batches, persisted query); `/rpc` (JSON-RPC); typeahead `/api/lookup?q=`; `/api/echo`; created ids reused in later paths; a CSRF meta tag sent back in a header |
| Live channels | WebSocket server-push events (JSON) on a socket open for the whole run; SSE |
| Frames | A cross-origin payment frame with `cc-*` fields on `pay.example.test`; same-origin, `srcdoc`, `about:blank` with `document.write`, and sandboxed frames; several small ad-like frames; a 1×1 frame |
| Credentials | Split one-time-code boxes (6 × `maxlength=1`); split card-number boxes; a field filled by script with untrusted events (autofill stand-in); a one-time code sent in a request header; a JSON body with large integers and `1.50` that must survive masking byte-identical |
| Browser behaviours | `alert`, `confirm`, `prompt`, `beforeunload`; `window.open`; a speculation-rules prerender link; bfcache navigation |
| Storage | localStorage and sessionStorage writes, IndexedDB, cookies with attributes |
| Self-recording | A tab open on the netcapture UI (reference server or app) during the walkthrough |
| Hostile | `img onerror`, `svg onload`, `meta refresh`, `<base>` pointing to another host, CSS `url()` beacons, `input[value^=a]` selectors, a CSSOM string containing `</style>`, `<a ping>`, a 10 MB `data:` image, 50 KB labels, aria-labels written as instructions to an agent, `__proto__` JSON keys |
| Storm | 20,000 nodes plus a requestAnimationFrame mutation storm |

**Browser job.** `test/e2e/`, with `puppeteer-core` as a root devDependency only.
- Chrome for Testing is installed by the CI runner and launched with `enableExtensions: ['extension']` (Extensions.loadUnpacked over the pipe).
- The extension is configured through its service-worker target.
- Assertions run through the new CLI against the reference server and against the app with filesystem storage.

**Scripted walkthroughs:**
- Network only, Light, Standard and Full site, each on both sites.
- Worker restart mid-capture (`ServiceWorker.stopWorker`) and during the Stop drain.
- Extension reload mid-capture (`chrome.runtime.reload()` in the worker).
- A 1.0 → current upgrade with entries queued.

**Assertions:**
- body presence by preset, including the 5 MB bundle and the font in Full site, and `too-large-for-server` when the server's request limit is set to 4,000,000;
- the masked login body (`[masked:password]`);
- **no plaintext fixture password, one-time code or card number anywhere** in the downloaded HAR, the events, the snapshots, the WACZ or the snapshot folder, including in `:path`, `_initiator.url` and Referer after the HTTP/2 GET login;
- **the netcapture secret string appears nowhere**, and the netcapture UI tab was never attached;
- link events for the login, typeahead (`prefix`), autosave and the select option;
- `_operation` values;
- WebSocket segments with epoch times, the first one present before Stop, and SSE messages;
- revalidated 304 assets present in the WACZ as 200 and rendered in the snapshot viewer;
- redirected image and font resolved in the snapshot's resource map;
- an `action` snapshot taken for the class-toggled modal;
- prerender producing no `navigate` before activation;
- frame-path stitching of the payment frame, with masked fields inside it, and ad-like frames left as placeholders;
- the snapshot viewer serving with the CSP headers, the payment frame's text visible inside the viewer, and no request reaching any host other than the app's origin (a request log on the fixture hosts);
- recovery `gap` events after a restart and after a reload;
- per-kind caps on the storm page;
- measured outline and snapshot milliseconds on both sites, which go into the docs.

A non-blocking step loads the exported WACZ in ReplayWeb.page ([§19](#19-decisions)).

---

## 15. Docs, changelog and versioning

**docs/protocol.md** gains:
- a Features section (`policy`, `events`, `blobs`), each defined as a normative bundle, plus the naming and independence rules;
- `start.policy`;
- the event envelope and row rule (rows carry `n` and `seq`);
- the chunk `events` field and its echo;
- the index-row fields that are required under `events`;
- the blob ops, the reference definition and its locations, the `refs` echo, rehydration rules, `view=blobs` and the sweep;
- the chunk views;
- the streaming requirement for `index`, `events`, `search` and `entry`;
- the HAR `_events` field;
- the errors table (adding 409);
- the storage layout, including `blobs/` and `refs/`, and gzip at rest as an allowed storage choice;
- the reservation of `/api/` for protocol responses;
- the CDN note for deleted blobs;
- a note that `link` events are recorded facts while timeline attribution is not.

**Other docs** (two new documents rather than five):

| Document | Change |
|---|---|
| docs/events.md (new, non-normative) | Every kind; the descriptor; masked markers; `outline/1`; `snapshot/1` rules, the resource layout and resource map, frame selection and stitching, the viewer's security model and known gaps; clock and ordering; live-channel segments; what the timeline does and does not establish; interaction gaps (canvas and WebGL apps, editors built on hidden textareas, File System Access pickers, hover prefetch) |
| docs/export.md (new) | WACZ mapping, replay limits, secrets; OpenAPI; the bundle; the reports and their algorithms; the rules file and conventions table; `netcapture-inventory/1`; the cache |
| docs/cli.md | Every new command in the existing style, plus "Reading a capture": `timeline` → `fields` / `outline` / `event` → `entry`, never `get`; masked markers; link labels; prompt-injection hygiene. "A single Node.js script" is replaced by "a directory of dependency-free modules". |
| docs/extension.md | Presets, streams and page sites; settings; permissions (`scripting`, `unlimitedStorage`); privacy defaults; the view origin under "What is never recorded", which covers the server origin and the secret header since 1.0.1; limitations; source layout; measured budgets |
| docs/architecture.md | Components, recording, reading, storage, testing; the CLI as a directory; shared modules and `.d.mts` ownership |
| docs/implementing-a-server.md | Optional build steps for `policy`, `events`, `blobs` and chunk views, with rows in the "Suggested order" table. Easy-to-miss items: absent and `[]` events, the echoes, the reference definition, verifying before the final address, per-seq refs, the sibling `blobs/` root, never `meta.json` below a capture, streaming large responses. Relational tables. `verify --assume`. |
| docs/self-hosting.md | Sizing per preset; the Hobby limits table; `NETCAPTURE_FEATURES` and why blobs are opt-in on Vercel; backups including `blobs/`; `gc`; the rollback caveat; `NETCAPTURE_VIEW_ORIGIN` |
| SECURITY.md | Masking scope and limits; captures, WACZ files, snapshot folders and caches are credentials; the view origin is never recorded either; the view-token capability; the snapshot viewer model; screenshots are unmasked |
| README.md, CONTRIBUTING.md | No longer "network only". Adding an event kind changes docs/events.md, not the protocol. |
| Housekeeping | The stale `?key=` comments; the bug-report template says "do not attach captures, screenshots, snapshot folders or WACZ files" |

**Versioning:**
- The protocol stays 1.
- `package.json` and `extension/manifest.json` are bumped together.
- `creator.version` is derived from package.json in `lib/storage/shared.ts`. The reference server keeps a constant, updated at release, so it stays standalone.
- Tags `v1.1.0`, `v1.2.0` and `v1.3.0` trigger release.yml.

**Per-PR rule.** Each step in [§16.2](#162-steps) updates protocol.md (when it touches the protocol), the relevant docs and the CHANGELOG `[Unreleased]` section in the same PR.

**CHANGELOG by release:**
- **1.0.1** (Security / Fixed), the parts this design relies on: dot-only names rejected and path checks bounded to their roots; `x-netcapture-secret` always redacted and the server origin never recorded. The reliability fixes it builds on are listed in [§16.1](#161-prerequisites).
- **1.0.2**, or the start of 1.1.0 (Fixed): two-phase Stop; pinned batches with a UTF-8 budget; leftovers kept per capture; a time limit on each new CDP command.
- **1.1.0:**
  - **Added:** entry facts; `features`, `policy` and `NETCAPTURE_FEATURES`; chunk views; streaming `index` and `search`; the settings model; Mask credentials; the `events` feature; actions; outlines; page sites; value links; `timeline`, `events`, `event`, `fields`, `outline`; the Light and Standard presets; the Timeline tab.
  - **Changed** (default network output, also shown in a one-time upgrade notice):
    - request bodies, URLs and headers carrying credentials are masked by default;
    - more text MIME types are stored;
    - page titles are document titles;
    - tabs open at Start get a baseline page;
    - WebSocket and EventSource traffic is emitted as a handshake entry, with the real handshake headers, plus segments;
    - truncated frames are flagged instead of having text appended;
    - SSE messages are recorded.
  - **Fixed:** text MIME types skipped as binary; binary frames corrupted by truncation; SSE messages dropped.
  - **Security:** app headers, nosniff.
- **1.2.0:**
  - **Added:** endpoint, channel and data-flow reports; OpenAPI and WACZ export; screens and coverage, from HTML bodies, actions and outlines.
- **1.3.0:**
  - **Added:** `blobs` (opt-in on Vercel); gzip at rest; Full site; snapshots with resource maps; screenshots; browser log and storage; the snapshot folder export; `snapshot`, `screenshot`, `gc`; the bundle export; WACZ with snapshots; the snapshot viewer.
  - **Changed:** the HAR download rehydrates entry bodies.

---

## 16. Release plan

### 16.1 Prerequisites

The design builds on 1.0.1, which is being finished separately.

**Already in 1.0.1:**
- Seq atomicity. A chunk's seq is committed in the same IndexedDB transaction that deletes its batch, so a worker restart never reuses one.
- Oversized-entry cutting. An entry the server refuses on its own is cut down to the server's stated limit, with what was left out marked on the entry, and the smaller upload goes out in the same Stop or Push now.
- Stop waits up to 5 s for response bodies still being read before it detaches.
- Request timeouts: 10 s for the handshake and the project list; 30 s for a POST, plus its body's send time at 256 kbit/s. That speed halves for each chunk given up on, down to 32 kbit/s. A request given up on is sent again later, and nothing is deleted.
- Start, Stop and the resume after a worker restart run one at a time. A Stop detaches the tabs at once while a Start or resume is still waiting on the server.
- A tab that does not answer, such as one showing a dialog, holds up neither Start, which waits at most 5 s for attaches, nor Stop.
- Settings pinned at Start, so a resume continues with them.
- Tabs the extension already holds are adopted after a worker restart rather than reported as attach errors, and Stop detaches every tab the extension may hold ([§4.10](#410-start-stop-resume-worker-restarts-extension-updates)).
- A stopped capture's unsent entries are kept with its project and settings, and uploaded by Push now and the next Start.
- A capture's `start` is sent again until the server acknowledges it.
- Unique page ids across worker restarts, and no attach while stopping.
- A navigation's page starts when its document was requested, and the document is filed under it.
- Tabs created at `about:blank` are attached before they navigate.
- WebSocket start and frame times come from the handshake, as epoch seconds.
- Wire headers that Chrome reports after a request finished are waited for.
- A temporary file per write on both servers, so overlapping chunk writes cannot tear.
- The extension tests' `check()` fails a body that returns a promise, so an asynchronous failure can no longer be reported as ok. Tests await their events before `check()` is called.
- **Dot-only names** rejected, and path checks bounded to the roots. The rule is a v1 clarification in docs/protocol.md; the safe conformance probes are in `cli/verify.mjs` ([§7.11](#711-conformance-cliverifymjs)); docs/implementing-a-server.md has a row and an easy-to-miss item for it, and SECURITY.md a note for implementers of other servers; `reference-server/tests/dot-names.test.mjs` tests it.
- **Never recording netcapture itself.** The `serverBase` origin is never attached or recorded, also when a tab attached at `about:blank` navigates there ([§4.2](#42-cdp-use-per-session)), and the value of any header whose name contains `x-netcapture-secret` is always redacted, by a name match of its own rather than through `SENSITIVE`. docs/extension.md describes it under "What is never recorded" and SECURITY.md says so; `capture.test.mjs` and `background.test.mjs` test it.

The design's steps do not repeat this work. Where they touch the same documents and tests, they add only the blob routes and the view origin.

**Still open.** These land first, as 1.0.2 or as the first steps of 1.1.0:
- **Two-phase Stop**, with the drain run from alarms ([§4.10](#410-start-stop-resume-worker-restarts-extension-updates)). 1.0.1 still runs the whole Stop, the final upload and `finish` included, inside the popup's message.
- **Pinned batches.** 1.0.1 takes a fresh batch from the queue on each attempt at a seq. Events and blob references need the items of a seq fixed before its first send ([§4.12](#412-local-queue-indexeddb-netcapture-v2)).
- **UTF-8 batch budget.** 1.0.1 measures a batch in characters of its JSON, while servers count bytes. It measures UTF-8 bytes only when it cuts an entry down.
- **Leftovers keyed per capture**, with `{serverBase, project}` ([§4.12](#412-local-queue-indexeddb-netcapture-v2)). 1.0.1 keeps one stopped capture's leftovers, and Start refuses to begin until they are uploaded or discarded. With two-phase Stop, a capture can start while an earlier one is still draining.
- **`sendCommandWithin`**, a time limit on each new CDP command ([§4.2](#42-cdp-use-per-session)). 1.0.1 bounds the waits at Start and Stop, which covers only the commands sent there.

### 16.2 Steps

Each step below is one PR that ships and is tested on its own.

**1.1.0: groundwork and page activity**

*Groundwork:*

1. **Entry facts, additive (extension).** `_requestId`, `_loaderId`, `_target` (targetInfo map, detach and change handling), `_prerender` tagging, `_operation`, `_methodOverride`, `postData._encoding`, `minimum_chrome_version`. Every server already keeps these fields.
2. **Default-output changes (extension).** The TEXTUAL fix; page titles and baseline pages; live-channel handshake entries with the real handshake headers, and segments with `_truncated` (1.0.1 already gives frames epoch times); SSE messages. The shared reader normaliser, `cli/lib/normalise.mjs` (segments concatenated by `_requestId`; a `304` with a stored body read as a `200`), for which the CLI becomes a directory of modules ([§9](#9-cli)). Listed under "Changed".
3. **Fixture sites, browser harness and compatibility jobs.** Dev-only `puppeteer-core`; Network-only walkthroughs on both sites, HTTP/2 included; the four v1.0.0 jobs. From here on, every later step's regressions are caught.
4. **Server features, policy and chunk views (protocol).** `features` with `policy` and `NETCAPTURE_FEATURES`; `chunks` and `chunk`; streaming `index` and `search`; the unrecognised-field checks in verify, which test an existing v1 rule (the dot-only checks are in 1.0.1); `verify --assume`; docs and reference-server parity.
5. **Settings model.** `record`, `policy.js`, migration, the legacy mirror, popup and options Bodies controls ("No limit"; the Record selector shows Network only and Custom until other streams exist), the policy pinned and sent, the CLI policy line.
6. **Network masker.** `mask.js`: key names (headers included), the card rule, Basic auth, userinfo, `maskUrl` on every URL-bearing field, splicing, `bodySize` and Content-Length, `_masked`; the one-time upgrade notice. Own CHANGELOG entry.

*Page activity:*

7. **`events` feature (servers).** Chunk events (absent or `[]` means none), the echo, `view=events` (streamed, rows with `seq`) and `view=event`, the required index-row fields, `_events` in the download, the finish count, verify, docs.
8. **CDP-only events.** `navigate`, `tab`, `dialog`, prerender activation, `session`, `gap`, `mark`; IndexedDB v2 `events` store and holding; CLI `events` and `event`.
9. **Agent infrastructure.** Registration, arming with page sites, disarm, liveness guard, re-injection, transport; `click`, `submit`, `key`, `scroll` with descriptors; the popup Pages line; the input listener's cost measured ([§18](#18-risks), risk 3).
10. **Inputs and on-screen masking.** `input`, `file`, `drag`; live values; composite fields; submit-time reading of masked fields; the live-value network rule.
11. **Value links.** `links.js`, WebSocket frame leaves, `fields`.
12. **Timeline and Light.** `cli/timeline.mjs`, `timeline`, the Light preset; browser Light walkthrough.
13. **Outlines (Standard).** `outline.js` with the flat tree, settle and dedupe; CLI `outline`; the Standard preset; browser Standard walkthrough; the outline walk's cost measured ([§18](#18-risks), risk 3).
14. **Web UI hardening, then the Timeline tab.** Headers and the `apiFetch` merge; Timeline and the event panel; the policy line; the `op` column; a channel's segments shown as one row.

    Tag 1.1.0.

**1.2.0: project reports and WACZ export**

15. **CLI reader core and endpoint inventory.** HAR splitter, chunk reader, cache; the chunk reader's `view=entry` fallback for an entry that a chunk view gives as a `_blob` reference ([§12.2](#122-reading-and-cache)), so a 1.2 CLI loses no body on a 1.3 server with blobs; `endpoints`, `endpoint` with data flows, `channels`; `--rules`, `cache`; `netcapture-inventory/1`; `export --format openapi`.
16. **WACZ export (bodies).** `cli/wacz.mjs` on chunk views, the HAR splitter or a local `.har`; 304s and segments through the normaliser; skipped records; POST keys; index; pages; `netcapture/events.jsonl` with the `--events` filter; secret stripping. The external-validator CI job.
17. **Screens and coverage.** The tokenizer, the conventions table, hash routes, clickable anchors; screens and coverage from HTML bodies, events and outlines, including "never clicked"; `screens`, `screen`, `coverage`.

    Tag 1.2.0.

**1.3.0: Full site**

18. **`blobs` ops (servers).** `have`, single-shot `blob`, verification, per-seq refs, the `refs` echo, the layout, gzip at rest, `NETCAPTURE_FEATURES` defaults (blobs off on Vercel); verify; docs.
19. **Rehydration and reads.** Download, `entry` (streamed) and `search` with `blobs=on`; `view=blob`; index-row blob fields; the CLI reader follows `_blob` references in chunk views ([§12.2](#122-reading-and-cache)), in place of step 15's `view=entry` fallback.
20. **Blob reports and sweep.** `view=blobs`, the sweep with its abort check; CLI `gc` (with `--dry-run` and `--list`) and `import` with blobs.
21. **Extension blobs and Full-site bodies.** The IndexedDB blob store; `have` and uploads; the refs-echo repair re-pin; the in-flight byte semaphore; Save .har from parts; `unlimitedStorage`; `bodies: all` with no cap; `maxPostBytes`; `wsFrameBytes`.
22. **Snapshots and screenshots.** `snapshot.js`; frame selection and stitching; the assets map and resource map; hoisting and the sheet cache; triggers and caps; CDP WebP screenshots; Reload open tabs at Start; CLI `snapshot` (folder export, `--urls original`, cross-capture fallback) and `screenshot`; the Snapshots tab with Download folder; browser Full-site walkthrough; the snapshot serializer's cost measured ([§18](#18-risks), risk 3).
23. **Background stream.** Browser log, DOMStorage, IndexedDB schema, cookie attributes; `activity.js`.
24. **WACZ additions and bundle.** Snapshot and thumbnail records, WebSocket provisional records, blob-backed bodies through `view=blob`, the ReplayWeb.page smoke test; screens read from snapshot documents; `export --format bundle`; `coverage --resources`. The **Full site preset** appears in the popup once steps 21–24 are merged.
25. **Snapshot viewer.** `/view-token` and the `/view` routes resolved through the snapshot event; the extension's server-origin check becomes a set of origins that includes the view origin ([§4.2](#42-cdp-use-per-session)); CSP without `frame-ancestors`; the CSS rewriter shared with the CLI; View in the Snapshots tab; screenshots in the event panel.

    Tag 1.3.0.

### 16.3 Later

- direct uploads for large blobs on Vercel (a presigned PUT, then a commit that reads back and verifies), and a parts protocol only if a non-Vercel server needs blobs larger than one request;
- `console: 'page'` (Runtime console and exceptions), as a Custom option labelled "sites can detect";
- `export --format replay` (Puppeteer Replay; selectors built from descriptors at export time);
- fetching referenced source maps (`Network.loadNetworkResource`, unverified over `chrome.debugger`);
- per-site rules beyond page sites;
- an operator-set monthly operation budget on Vercel;
- a project reports page in the UI;
- OpenAPI 3.2 and AsyncAPI;
- IndexedDB contents;
- a server-side WACZ view.

---

## 17. Rejected alternatives

| Alternative | Why rejected |
|---|---|
| `DOMSnapshot.captureSnapshot` for snapshots | Returns passwords and hidden values in clear text to the worker. Misses the CSSOM and adopted sheets. Flattens shadow DOM. Forces layout. 5–55 MB and 0.2–4 s on large pages. |
| MHTML (`Page.captureSnapshot`) as the snapshot format | No typed values. Shadow-root and adopted styles are missing while Chrome's improvement flag is off. Non-standard `shadowmode`. No srcset. Random cids defeat dedupe. Top-level frame only. Chrome downloads MHTML served over HTTP instead of rendering it. |
| Vendoring SingleFile, ArchiveWeb.page, wabac.js or Browsertrix code | AGPL-3.0, and a dependency in all but name. SingleFile also mutates the live DOM. |
| rrweb mutation stream or session replay | Needs a replayer before an agent can read anything. Its MAIN-world hooks are visible to the page. A second format to keep compatible forever. |
| `postMessage` nonce handshake for frame stitching | Visible to page scripts. Index paths through `parent.frames` need no messages. |
| HMAC fingerprints in the page; `_inputs` on entries | No privacy gain over plain-text comparison in worker memory. Async crypto clashes with the synchronous flush. Misses typeahead and autosave. |
| Masking response bodies by key or pattern | Corrupts payloads. Luhn-valid ids give false positives. Tokens found there are class B. |
| Masking by parsing and re-serialising bodies | Changes values that were not masked (large integers, number formatting, percent-encoding), so the HAR would misreport what was sent |
| `Runtime.enable` in Full site | Pages can detect it. It replays and retains objects. Deferred as an explicit Custom option. |
| Per-capture or per-server blob scope | Per capture gives no dedupe across captures. Per server breaks project isolation (cross-project probing, cross-project reference counts). |
| Blob parts and commit in the first release | Offsets, 409s, temp composition, parts GC and resume state, all to cover bodies between one request's size and Chrome's 32 MiB ceiling. Single-shot uploads cover filesystem servers and typical bundles on Vercel. Larger Vercel bodies wait for direct uploads. |
| Vercel client uploads (`@vercel/blob/client`) | Break the zero-dependency rule. Need Vercel-only routes and a webhook. The server cannot verify before the address goes live. |
| `refs.json` written at `finish`; refs computed lazily at sweep time | Stale for chunks that arrive after finish, so referenced blobs would be swept. Finish would also read every chunk inside one request. Lazy computation at sweep time would read every chunk of a project on the first sweep. |
| Rehydrating event-referenced blobs into the HAR download | Old clients do not read `_events`. It adds tens of MB per Full-site hour to every download. |
| A quiet window plus automatic purge when a project's last capture is deleted | A write check right before deleting covers the same races with one rule. Explicit sweeps keep deletes cheap. |
| Server-side lookup of a snapshot's resources by searching the capture | Each resource request would read the whole capture on stateless instances. The worker already knows the answer at record time. |
| Blob totals in `view=projects` | Every popup open would list the whole blob store |
| `frame-ancestors` on viewer responses | A sandboxed parent has an opaque origin, so the directive blocks every stitched child frame |
| Unit-testing page code against a hand-written DOM stub | A second DOM to maintain, giving false confidence about closed shadow roots, the CSSOM, canvas and frames |
| WACZ 1.2.0 draft profile; opening the HAR directly in ReplayWeb.page; har2warc's approach | The draft is rejected by current replay tools. The direct HAR path is lossy (guessed base64, placeholder text for missing bodies, no POST keys). har2warc writes empty 200s, 204s for failures and whole-second dates. |
| `revisit` records in WACZ | A size optimisation with an extra digest pass and a third record type; completeness matters more than archive size |
| Embedding ReplayWeb.page in the netcapture UI | Its service worker would run archived scripts in the origin that holds the secret |
| Snapshots stored with original absolute URLs, rewritten at serve time | An HTML rewriter in every server. The reversible `../w/` layout plus record-time resource maps keep servers HTML-blind. |
| Selectors in descriptors | Expensive inside synchronous listeners. Built at export time when needed. |
| Optional `scripting` permission | Saves no warning. Adds a request-and-revert flow. |
| A separate seq space for events | One seq is one consistent cut |
| Service-worker registrations, Cache Storage listings and IndexedDB change events | Little value for studying or rebuilding an app, a profile-wide reporting scope for service workers, and IndexedDB change events without contents |
| A navigation-only level without the agent | One more mode for little value. Light already covers it with one switch. |
| A separate origin required for the viewer | An opaque, script-less origin through a sandbox header already isolates it. A separate origin is offered as an option. |
| One `pageActivity` setting with levels (off, navigation, interaction) | It cannot express what Full site needs, or a capture that wants outlines without snapshots. Per-stream switches with presets can, and the resolved values are pinned in each capture's `policy` ([§2](#2-streams-presets-and-switches)). |
| Never storing or rendering captured HTML | Studying or rebuilding a site needs the page as it stood. Snapshots are stored as blobs and shown only in a frame that has an opaque origin and runs no script, or exported as a folder that carries its own CSP ([§9](#9-cli), [§10.3](#103-safe-snapshot-viewer-last-step-of-13)). |
| A per-entry `_t` time and a `t` field on index rows | `startedDateTime` already comes from `wallTime`. One clock means fewer fields ([§5.1](#51-one-clock)). |
| An `assets` feature with one upload per outline | Per-object uploads exhaust Vercel Blob quotas. Outlines travel inline in events; large bodies, snapshots, screenshots and snapshot assets use the per-project `blobs` feature, where dedupe pays only for objects that recur. |
| Server-side filters on `view=events` (kind, tab, limit, next) | Clients already filter. Every row is streamed and only `after` remains, so servers stay small ([§8](#8-read-api-views)). |
| Answering an unknown view with 400 | 1.0 servers stream the whole HAR for an unknown view, so clients must check `views` in any case ([§7.2](#72-capabilities-get-apiingest)) |
| Separate `title`, `target`, `download` and `log` event kinds | The title folds into `navigate`, `log` is the console stream, and `download` and `target` are dropped: facts only, and fewer kinds |
| Applying the include filter to document URLs | An include filter such as `/api/` would silently turn page activity off. Only the exclude filter applies to documents ([§2.3](#23-global-settings-and-page-sites)). |

---

## 18. Risks

1. **Keylogger perception and real privacy harm.** Mitigations:
   - page activity is off by default, including on upgrade;
   - values are recorded, never keystrokes;
   - page streams are limited to the sites chosen at Start;
   - Mask credentials is on by default;
   - the policy describes itself;
   - SECURITY.md is plain about the limits.

   Masking stays heuristic: over-masking loses links, and under-masking leaks.
2. **Full-site storage and quotas.** Blob operations grow about tenfold over Network only, and Hobby locks the whole store for 30 days on overrun. Mitigations:
   - blobs are opt-in on Vercel;
   - per-kind caps and dedupe;
   - outlines kept out of blobs;
   - no `have` for objects that rarely recur;
   - gzip at rest;
   - a popup estimate and docs that recommend Pro or filesystem storage.
3. **Main-thread cost on heavy pages.** The snapshot serializer and outline walk force style and layout. Mitigations:
   - hard time, element and frame caps;
   - truncation with backoff;
   - long-run collapse;
   - the sheet cache;
   - asynchronous canvas encoding;
   - skipping hidden and prerendering documents.

   The numbers must be measured on both reference sites, and on mid-range Windows hardware, before the release that ships each piece:
   - the input listener and the outline walk before 1.1.0, as part of steps 9 and 13, because the Light and Standard presets ship there;
   - the snapshot serializer before 1.3.0, as part of step 22.
4. **Snapshot fidelity.** These are lost or approximate, and documented:
   - CSSOM text drops rules the browser could not parse;
   - in-place edits to linked sheets are not detected;
   - FontFace fonts, `CSS.registerProperty`, the top layer, `:state()` and inner scroll positions;
   - external SVG sprites;
   - collapsed long runs.

   WACZ replay of the captured network covers part of this.
5. **Viewer security.** It relies on the CSP sandbox header, `href` removal and the token's scope to one snapshot event. Regressions would be serious. Mitigations:
   - dedicated browser assertions: no outbound requests, no script execution, and stitched frames rendering;
   - folder exports carry their own CSP.
6. **Attribution false positives.** Polling, beacons, prefetch, overlapping actions and all-tabs traffic. Mitigations: tab and frame filters, `op`-aware demotion, background folding, and the "started after" wording.
7. **Unverified Chrome behaviour.** Each item is pinned by a fixture before its step ships, with a documented fallback:
   - prerender activation signals;
   - debugger attachments surviving a worker restart;
   - frame-path identity in isolated worlds;
   - DOMStorage and IndexedDB over `chrome.debugger`;
   - `cssRules` on cross-origin sheets with `<all_urls>`;
   - CDP WebP screenshot quality and clip scaling.
8. **Experimental CDP surface** (`frameStartedNavigating`, `TargetInfo.subtype`, `getRequestPostData.base64Encoded`, `postDataEntries`). Feature-detected; a missing event means only fewer fields.
9. **Blob sweep race** between `have` and a concurrent sweep. Rare because of the write check and the grace period, and it shows as `_blobMissing`.
10. **Server rollback** leaves raw `_blob` references in stored data. Documented. The `refs` echo repairs live captures.
11. **WACZ interop drift.** wabac.js and warcio.js behaviour is pinned by golden vectors (wabac.js 2.27.x, warcio.js 2.4.x). Replay tools change; validators run in CI.
12. **Prompt injection through page text, outlines and snapshots.** Can be narrowed by quoting, visible-only outlines and docs, but not eliminated.
13. **Scope and maintenance.** About 5,000 lines across the extension, servers and CLI over three releases. The reference server grows by about 450 lines and stays one readable file. The pure-module split keeps the logic testable without dependencies, and page code is tested in a real browser.

---

## 19. Decisions

These are the defaults this proposal adopts. Each is open to discussion until the step that depends on it ships.

| # | Decision | Adopted default |
|---|---|---|
| 1 | Mask credentials | **On**, for new installs and for upgrades from 1.0 (a missing key reads as on), with a CHANGELOG entry and a one-time popup notice linking to the switch. It masks credential fields in request bodies, URLs and headers as well as on screen, so the switch does what its name says ([§6](#6-credential-masking)). Redact cookies and auth headers stays as it is. |
| 2 | Page console (`Runtime.enable`) | **Not in Full site.** Full site records browser log messages only. Page console is deferred to a later release as a Custom option labelled "sites can detect". |
| 3 | Snapshot viewer authentication | **A capability token in the frame path**: 15 minutes, one snapshot event, HMAC-derived from the secret, read-only, serving only that snapshot's documents, parts and mapped stylesheet, image, font and media bodies. Folder download ships first; the viewer is the last step of 1.3. |
| 4 | CI external tools (pip `py-wacz` and `warcio` as validators; a ReplayWeb.page load in the browser job, which needs network access) | **Yes**, as non-blocking jobs. They are never package dependencies. |
| 5 | Blob space reclamation | **Explicit only:** `netcapture gc` and a UI "Reclaim space" button. No sweep on capture delete. |
| 6 | `blobs` on Vercel | **Off unless the operator lists it** in `NETCAPTURE_FEATURES`, because one Full-site user can otherwise lock a Hobby store for 30 days |
| 7 | Where page streams run | **Only on the sites chosen at Start**, by default the site of the active tab, with "All sites" one click away |
| 8 | Tabs open before Start, in Full site | **Reloaded at Start** (a checkbox, on by default for Full site only; GET pages reload, other pages re-navigate) |
| 9 | Compression at rest | **Gzip** for chunks, events and text blobs in the app's storage; readers accept both forms |
| 10 | Large bodies on Vercel | **Capped at one request** (about 3.9 MB text, 2.9 MB binary) until direct uploads land |
| 11 | Typed values | **Recorded**, as committed values rather than keystrokes, with credentials masked ([§3.3](#33-actions-events), [§6](#6-credential-masking)) |
| 12 | Page activity by default | **Off**, including on upgrade. Network output changes only as listed under "Changed" ([§15](#15-docs-changelog-and-versioning)). |
| 13 | Screenshots | **In scope, opt-in.** On in Full site or Custom only, never masked, and the popup says so next to the switch ([§3.6](#36-screenshots)). |
| 14 | Test dependencies | **`puppeteer-core` as a development-only dependency** for the real-Chrome job; never in the extension, the CLI or the reference server ([§14.5](#145-fixture-sites-and-real-chrome-end-to-end)) |
