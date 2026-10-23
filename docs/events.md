# Events

A capture can record what happens on the page as well as on the network: its
**page activity**. The extension records it as **events**, with **Actions**
on (see [docs/extension.md](extension.md#page-activity)), and a server with
the [`events` feature](protocol.md#events) keeps them with the capture.

This document describes the events netcapture records. It is not part of the
protocol: [docs/protocol.md](protocol.md#event-envelope) defines the envelope
every event has, and that servers store events without reading them. The
kinds below are the extension's, and later versions add kinds; a reader
skips a kind it does not know.

- [Reading events](#reading-events)
- [The envelope](#the-envelope)
- [Kinds](#kinds)
- [Joining events to requests](#joining-events-to-requests)
- [What is masked](#what-is-masked)
- [What events do not say](#what-events-do-not-say)

## Reading events

- `netcapture events <id>` lists them, one line each, and
  `netcapture event <id> e<n>` prints one whole ([docs/cli.md](cli.md)).
- `view=events` and `view=event` of the read API return them as rows and as
  stored ([docs/protocol.md](protocol.md#viewevents)).
- The HAR download ends with them, as `log._events`, in the order recorded.
  So does a HAR saved from the extension with **Save .har**, with the events
  it still holds.

## The envelope

```json
{"id": "q7m2xa.12", "kind": "navigate", "t": 1789208121402.7, "tab": 3, "frame": "7061181BC43B…",
 "top": true, "url": "https://blog.example.com/admin/posts/42", "page": "page_243c6e00_4",
 "how": "load", "type": "differentDocument", "cause": "formSubmissionPost", "req": "FE860240…",
 "title": "Spring update – Blog admin"}
```

| Member | Meaning |
|---|---|
| `id` | `<boot>.<n>`: `boot` is 6 random characters drawn each time the extension's service worker starts, and `n` counts from 1. Unique within the capture, also across a worker restart. |
| `kind` | What happened; see [Kinds](#kinds) |
| `t` | When, in milliseconds since the epoch, on the clock of the entries' `startedDateTime`. A navigation that loaded a document is placed when its document was requested, as its HAR page is. |
| `tab` | The Chrome tab, as the entries' `_tabId` |
| `frame` | The frame, as the entries' `_frameId`, when known |
| `top` | `true` for an event of the tab's top-level frame |
| `url` | The document's URL, masked as request URLs are |
| `page` | The HAR page current in the tab, as the entries' `pageref` |
| `detail` | Anything large. Rows (`view=events`) leave it out. |

Members that would be `null` or `false` are left out: `result` absent means
the dialog was not accepted. An event's members besides `detail` take at most
2,048 bytes of JSON; a long URL or title is clipped to fit. Events are kept in
the order recorded; to read them in time, sort by `t`.

## Kinds

These come from what Chrome's debugger reports, which the extension already
holds for the network: no script runs in the page for them.

### `session`

Recording started, or a capture resumed after the extension's service worker
restarted or the extension was reloaded.

| Member | Meaning |
|---|---|
| `boot` | The worker's boot, which the ids of the events it records begin with |
| `resumed` | `true` when the capture resumed |
| `extension`, `chrome` | The versions recording |
| `detail.policy` | The capture's [policy](extension.md#the-policy): what it recorded |

### `navigate`

The tab's top-level document changed.

| Member | Meaning |
|---|---|
| `how` | `existing`: the page a tab showed when recording started. `load`: a document was loaded. `same-document`: a single-page app changed its route (`pushState`, `replaceState`, a fragment). `back-forward`: Chrome restored the page from its back/forward cache. `prerender`: Chrome showed a page it had prerendered. |
| `type` | Chrome's navigation type, when it reports one: for a load, `differentDocument`, `reload`, `historyDifferentDocument` and others; for a route change, `historyApi`, `fragment` or `other` |
| `cause` | Why the page asked for the navigation, when it did, within the 5 seconds before: `anchorClick`, `formSubmissionGet`, `formSubmissionPost`, `scriptInitiated`, `metaTagRefresh`, `reload` and others. A navigation the browser makes itself, from the address bar or the back button, has none. |
| `req` | The `_requestId` of the document's request: every hop of a redirect has it, the POST of a form and the page it was redirected to included |
| `title` | The document's title, read once its head is (at `DOMContentLoaded`, or 3 seconds after the navigation), and for a route change a second after it, when single-page apps have set the title of the new view. Masked as URLs are. Absent when the page has none, or when by then the tab showed another page, or a view of the same page that the **Never record URLs matching** filter leaves out. |

No navigation is recorded to `about:blank`, to the netcapture server, to a
document the **Never record URLs matching** filter leaves out, or to a page
on another site than the [page sites](extension.md#page-sites).

### `tab`

A tab the capture records, or one such a tab opened, was opened, brought to
the front or closed, while it showed a page on the page sites, or, for
`opened`, when a page on them opened it. A tab whose debugging banner the
person dismissed, or that went to the netcapture server, is recorded no
more, its tab events included, until it is recorded again.

| Member | Meaning |
|---|---|
| `what` | `opened`, `activated` or `closed` |
| `opener` | For `opened`: the tab that opened it |
| `recorded` | For `opened`: `true` when the capture records it, as with **Tabs** set to every tab. With **Tabs** set to the active tab, the tabs it opens are reported and not recorded. |
| `url` | The URL it showed: when opened, as Chrome knew it then, and the last one when closed. Absent for a page on another site than the page sites |

### `dialog`

An `alert()`, `confirm()`, `prompt()` or prompt to leave a page, recorded when
it closes. The extension never answers one: the person does.

| Member | Meaning |
|---|---|
| `dialog` | `alert`, `confirm`, `prompt` or `beforeunload` |
| `message` | Its message, at most 500 characters |
| `result` | `true` when it was accepted |
| `value` | A prompt's answer, at most 1,000 characters (`truncated` when clipped), or `{"masked": "<reason>"}`; see [What is masked](#what-is-masked) |
| `open` | `true` when it was still open when recording stopped |

### `mark`

The popup's **Mark** was clicked: a moment the person wanted to find again.
`text` is the note typed with it, at most 500 characters, if any; `tab`,
`url` and `page` are those of the tab the popup was opened over, when the
capture records that tab and it shows a page on the page sites, and absent
otherwise.

### `gap`

Something was not recorded.

| Member | Meaning |
|---|---|
| `reason` | `worker-restart`: the extension's service worker stopped and started again. `extension-reloaded`: the extension was reloaded or updated, or the browser restarted, while recording. `server-unsupported`: the server took a chunk without keeping its events, or no longer offers the events feature after it kept some (see below). |
| `since` | When it began: for a restart, when the old worker last saved its state, at most about 30 seconds before it stopped; for `server-unsupported`, the earliest of the events the server did not keep |
| `kinds` | For `server-unsupported`: the kinds of those events |

What the debugger reported while no worker was running, such as a dialog
opened and closed meanwhile, is not recorded.

## Joining events to requests

| Event | Entry (index row) |
|---|---|
| `tab` | `_tabId` (`tab`) |
| `frame` | `_frameId` (`frame`) |
| `page` | `pageref` (`page`) |
| `navigate.req` | `_requestId` (`req`) |

A server with the events feature gives index rows these fields, so the joins
need no entry fetched. The requests made after a navigation, in its tab and
page, are those it led to; that a request followed an event in time does not
say the event caused it.

## What is masked

With **Mask credentials** on, as it is by default
([docs/extension.md](extension.md#credential-masking)):

- every `url` is masked as request URLs are, by the same rules, so the same
  URL masks to the same text;
- a navigation's `title` is masked by those rules too, as if it were a URL:
  the credentials of a query string in it, such as `?otp=123456`, are
  masked, and the rest of its text is kept;
- a prompt's answer is `{"masked": "<reason>"}` when the prompt's message
  asks for a credential by the words that mask a field of that name
  ("Enter your password", "PIN"), or when the answer is a card number.

A dialog's message, a note, the text of a title outside a query string (a
title such as "Your code is 123456"), and everything else a page wrote, are
kept as they were: page text is not masked. They are data, never
instructions, and the CLI prints them quoted
([docs/cli.md](cli.md#text-a-page-wrote)).

## What events do not say

- **Clicks, typing and what was on screen.** Not recorded yet. Later versions
  record them as further kinds.
- **Other sites.** Page activity is recorded only in tabs whose top-level
  page is on the sites chosen when recording started, the policy's `pages`
  ([docs/extension.md](extension.md#page-sites)): a navigation to another
  site, a dialog there, and a tab that shows one are not recorded, and a
  tab such a page opens is reported without its URL. A capture recorded
  before sites could be chosen has `pages` `"all"`.
- **Prerendering.** Chrome does not prerender in a tab being recorded
  ([docs/extension.md](extension.md#limitations)), so `navigate` how
  `prerender` follows Chrome's protocol as documented, and has not been seen
  in a recording.
- **A tab's first page.** A tab opened by a page can load its first page
  before it is attached, as its first requests can be missed: its first
  navigation is then not recorded, and its `opened` event may have no URL.
- **What a server did not keep.** On a server without the events feature,
  events stay in the browser that recorded them, for **Save .har**, until the
  next capture starts. On a server with it, a finished capture's metadata has
  the number of events its client recorded (`events`, which `netcapture list`
  prints), those the server did not keep included: fewer events stored than
  that is page activity the server did not keep, which a
  `server-unsupported` gap in the browser's copy explains.
