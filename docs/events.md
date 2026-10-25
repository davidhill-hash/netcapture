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
- [Actions on the page](#actions-on-the-page)
- [Target descriptors](#target-descriptors)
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
| `top` | `true` for an event of the tab's top-level frame; absent for one of a frame in it |
| `url` | The document's URL, masked as request URLs are |
| `page` | The HAR page current in the tab, as the entries' `pageref` |
| `detail` | Anything large. Rows (`view=events`) leave it out. |

Members that would be `null` or `false` are left out: `result` absent means
the dialog was not accepted. An event's members besides `detail` take at most
2,048 bytes of JSON; a long URL or title is clipped to fit. Events are kept in
the order recorded; to read them in time, sort by `t`.

## Kinds

The kinds in this section come from what Chrome's debugger reports, which
the extension already holds for the network: no script runs in the page for
them. Those under [Actions on the page](#actions-on-the-page) come from the
page agent, a script the extension runs in the page, out of the page's
reach.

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
| `reason` | `worker-restart`: the extension's service worker stopped and started again. `extension-reloaded`: the extension was reloaded or updated, or the browser restarted, while recording. `server-unsupported`: the server took a chunk without keeping its events, or no longer offers the events feature after it kept some (see below). `rate-limit`: a tab's actions came faster than 20 a second, after a burst of 100, and those over were not recorded. `queue-full`: the page agent could not reach the extension's service worker, as while it restarted, and held more actions than it keeps meanwhile (200, or 512 KB). `agent-unavailable`: the page agent could not run, because this Chrome cannot keep the extension's storage from content scripts, so no clicks, submits, keys or scrolls are recorded in the capture. |
| `since` | When it began: for a restart, when the old worker last saved its state, at most about 30 seconds before it stopped; for `server-unsupported`, the earliest of the events the server did not keep; for `rate-limit` and `queue-full`, the first action not recorded |
| `kinds` | For `server-unsupported`, `rate-limit`, `queue-full` and `agent-unavailable`: the kinds of the events not recorded |
| `dropped` | For `rate-limit` and `queue-full`: how many |
| `tab` | For `rate-limit` and `queue-full`: the tab they were in |

What the debugger reported while no worker was running, such as a dialog
opened and closed meanwhile, is not recorded.

## Actions on the page

What a person does on a page: recorded by the page agent, in tabs whose page
is on the capture's page sites, in the page and in every frame of it
([docs/extension.md](extension.md#the-page-agent)). Each has the envelope's
`tab`, `url` (the frame's document), `page`, and `top` or `frame`, and its
target in `detail.target` (see [Target descriptors](#target-descriptors)).
The row repeats the target's `role` and `name`, and for a click its `field`.
Only what a person did is recorded: an event a page's script made, as with
`element.click()`, is not. A scroll is the exception: one the page makes
itself is recorded as a person's ([`scroll`](#scroll)).

### `click`

A click, a middle click (`auxclick`), a double click or a right click
(`contextmenu`). `t` is when the button went down, and the target is the
element under it then, so that a click that removes what it clicked is still
described.

| Member | Meaning |
|---|---|
| `button` | `0` the main button, `1` the middle one, `2` the right one |
| `count` | `1`, or `2` for the second click of a double click. `0` for a click a key made, such as Enter on a button, which has no position. Absent for a right click |
| `x`, `y` | Where, in CSS pixels in the frame's viewport |

A double click is two clicks, the second with `count` 2; a right click is one
click, with `button` 2. A click on a `<label>` is the label's, once: Chrome
passes it on to the label's field as a click of its own, which is not
recorded. Enter in a field that submits its form is also a click on the
form's default button, `count` 0, before the `submit`: Chrome submits the
form by clicking it.

### `submit`

A form was submitted, by a button or by Enter in one of its fields.

| Member | Meaning |
|---|---|
| `name` | The form's name: its label, else its `name` attribute |
| `method` | `GET`, `POST` or `DIALOG`: the submitter's `formmethod`, else the form's `method` |
| `action` | The path and query it is sent to, masked as URLs are, at most 200 characters: the submitter's `formaction` when it has one, else the form's `action`, and for an empty or missing one the page's own URL, as the browser sends it, whatever a `<base>` says |
| `override` | The method a hidden `_method` field asks the server for, upper-cased, such as `PATCH`, when it is not `method` |
| `detail.submitter` | The button that submitted it, described |

`detail.target` is the form. A form a page's script submits with `submit()`
fires no submit event and is not recorded; its request is.

### `key`

A key pressed: Enter, Escape, Tab, the arrows, Page Up and Page Down, Home and
End, F1 to F12, and any key held with Ctrl or Meta, such as Ctrl+S. Never a
key that types a character (a letter, a digit, a space), never a key held with
AltGr or, on a Mac, with Option alone, which type characters, never a key
while an input method composes text, and never a key held down and
repeating. In a field whose value is a credential (see
[What is masked](#what-is-masked)), only Enter and Tab.

| Member | Meaning |
|---|---|
| `key` | The key, as `KeyboardEvent.key` names it: `Enter`, `ArrowDown`, `F5`, `s` |
| `mods` | The modifiers held, in this order: `ctrl`, `alt`, `shift`, `meta`. Absent for none |

`detail.target` is the element that had the focus.

### `scroll`

A scroller came to rest: the page, or an element that scrolls. At most one a
second for each scroller, with the latest position.

| Member | Meaning |
|---|---|
| `x`, `y` | Where it came to rest, in CSS pixels from its start |
| `maxY` | How far down it can go |

`detail.target` is the element, or `{"role": "document"}` for the page. A
scroll the page makes itself, as `scrollTo()` does, is recorded too: Chrome
reports it as it reports a person's.

## Target descriptors

What the element an action happened to is, in the words a reader of the page
would use, as `detail.target`: computed in the page when the action happens,
from the element the event names, or the nearest one above it, at most 12
levels up, that a person acts on (a link, a button, a form field, an element
with a widget role, a tab stop or a click handler). At most 1.5 KB of JSON.

```json
{"role": "button", "name": "Save", "nameFrom": "contents", "tag": "button", "testId": "save-post",
 "form": {"name": "Edit post", "id": "edit", "method": "POST", "action": "https://blog.example.com/admin/posts/42"},
 "context": ["main", "form \"Edit post\""], "rect": [120, 340, 64, 28]}
```

| Member | Meaning |
|---|---|
| `role` | Its role attribute, or the role its element has, from a table (`button`, `link`, `textbox`, `checkbox`, `combobox`, `heading`, `row`, ...). Absent for an element that has none, such as a `<span>` |
| `name`, `nameFrom` | Its name, approximately as a screen reader would give it, at most 160 characters, and where it came from: `labelledby`, `aria-label`, `label` (a `<label>` of the field), `contents` (its text), `value` (an input button's), `alt`, `placeholder` or `title`, the first that gives one |
| `tag`, `type`, `field`, `id`, `autocomplete`, `placeholder` | Its element, its `type` attribute, its `name` attribute, its `id`, and those two attributes |
| `testId` | Its `data-testid`, `data-test`, `data-qa` or `data-cy` |
| `label` | The text of its `<label>`, when that is not its name |
| `state` | Any of `required`, `disabled`, `checked`, `expanded`, `selected`, `readonly`, `invalid` |
| `form` | The form it is in: `name`, `id`, `method`, and `action`, masked |
| `context` | Up to 4 landmarks and groups it is in, the outermost first: `main`, `navigation "Primary"`, `form "Edit post"`, `dialog "Delete post"`, `table "Posts"`, `row "Spring update Edit"` |
| `rect` | `[x, y, width, height]` of its box, in CSS pixels in the frame's viewport |
| `shadow` | `open` or `closed` when it is inside a shadow root |
| `ignored` | `true` for an element matching **Never describe elements matching** in Settings, or inside one: the descriptor is then this alone. The text of such an element is in no other descriptor either: not a name it labels, nor the `context` of a row or list item it is in. Every action in a frame inside one, of whatever origin, has this as its target |

A name never comes from what was typed: a field is named by its label, its
placeholder or its title, never its value, and an editable region by its
label, never its text. Nothing a descriptor says, its `label` and `context`
included, is read from an editable region, a select, or an element whose role
shows a value (a custom `textbox`, `searchbox`, `combobox` or `spinbutton`),
also when the element acted on is inside the region, as a link or a mention
in an editor is: such an element is described by its role and attributes,
and the editor's list items and rows are left out of `context`. Shadow DOM
is read as the page renders it: an element
inside an open or a closed shadow root is described as itself, and a slot by
what is put into it. A descriptor has no CSS selector.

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
  ("Enter your password", "PIN"), or when the answer is a card number;
- a submit's `action`, and a descriptor's `form.action`, are masked as URLs
  are, in the page, before the agent sends them;
- in a field whose value is a credential, only Enter and Tab are recorded of
  the keys: a password field, or one that has been one, as with a
  show-password button; one whose `autocomplete` says so
  (`current-password`, `one-time-code`, `cc-number`, `cc-csc`, ...); or one
  whose name, id, label or placeholder does, by the words that mask a
  request field of that name.

A dialog's message, a note, the text of a title outside a query string (a
title such as "Your code is 123456"), the names and labels in descriptors,
and everything else a page wrote, are kept as they were: page text is not
masked. They are data, never
instructions, and the CLI prints them quoted
([docs/cli.md](cli.md#text-a-page-wrote)).

## What events do not say

- **What was typed, and what was on screen.** Not recorded yet: a click in a
  field and the Enter that submits its form are, the characters typed are
  not, nor is what a select, a checkbox or an editable region came to hold.
  Later versions record typed values, and what a page showed, as further
  kinds.
- **Mouse movement, hover, selection and the clipboard.** Never recorded.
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
