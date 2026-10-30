# Events

A capture can record what happens on the page as well as on the network: its
**page activity**. The extension records it as **events**, with **Actions**,
**Outlines**, **Page snapshots**, **Screenshots**, **Console** or
**Storage** on (see [docs/extension.md](extension.md#page-activity)), and a
server with the [`events` feature](protocol.md#events) keeps them with the
capture.

This document describes the events netcapture records. It is not part of the
protocol: [docs/protocol.md](protocol.md#event-envelope) defines the envelope
every event has, and that servers store events without reading them. The
kinds below are the extension's, and later versions add kinds; a reader
skips a kind it does not know.

- [Reading events](#reading-events)
- [The envelope](#the-envelope)
- [Kinds](#kinds)
- [Actions on the page](#actions-on-the-page)
- [What the page showed](#what-the-page-showed)
- [The background stream](#the-background-stream)
- [Value links](#value-links)
- [Target descriptors](#target-descriptors)
- [Joining events to requests](#joining-events-to-requests)
- [What is masked](#what-is-masked)
- [What events do not say](#what-events-do-not-say)

## Reading events

- `netcapture timeline <id>` lists them with the capture's requests, in
  time, each request under the action it started after, `netcapture events
  <id>` lists them alone, one line each, `netcapture event <id> e<n>` prints
  one whole, `netcapture outline <id>` what the page showed, `netcapture
  snapshot <id> e<n>` a snapshot as a folder to open, and `netcapture
  screenshot <id> e<n>` a screenshot as its file ([docs/cli.md](cli.md)).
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
| `how` | `existing`: the page a tab showed when recording started, whose `page` is the tab's baseline page (`_baseline: true`), which it has when the URL filters let its URL through. `load`: a document was loaded. `same-document`: a single-page app changed its route (`pushState`, `replaceState`, a fragment). `back-forward`: Chrome restored the page from its back/forward cache. `prerender`: Chrome showed a page it had prerendered. |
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
it closes. The extension never answers one: the person does. A dialog is
recorded only in a tab whose page is one a navigation would be recorded to,
whatever frame opened it, and not when that frame shows the netcapture
server or a document the **Never record URLs matching** filter leaves out.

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
| `reason` | `cap`: more was found than a capture keeps, as `link` events past their caps (see [Value links](#value-links)). `worker-restart`: the extension's service worker stopped and started again. `extension-reloaded`: the extension was reloaded or updated, or the browser restarted, while recording. `server-unsupported`: the server took a chunk without keeping its events, or no longer offers the events feature after it kept some (see below). `rate-limit`: a tab's actions came faster than 20 a second, after a burst of 100, and those over were not recorded. `queue-full`: the page agent could not reach the extension's service worker, as while it restarted, and held more actions than it keeps meanwhile (200, or 512 KB). For the [background stream](#the-background-stream), `rate-limit` is a tab's log messages past 10 a second, or its storage and schema events past 50 a second after a burst of 100, and `cap` those past a capture's 2,000 log messages or 10,000 storage and schema events, the reports of a storage area past the 500 a capture tells apart (`kinds: ["storage"]`), and the databases of an origin past the 50 it tells apart or the agent reads (`["idb"]`); `kinds` says which of `storage` and `idb` were dropped. `untracked`: the debugger could not say when the databases of the tab's page change (`kinds: ["idb"]`), so its schemas are read only as its pages load and at Stop, and a database created and deleted in between is not recorded; said once a tab, until they are tracked again. `agent-unavailable`: the page agent could not run, because this Chrome cannot keep the extension's storage from content scripts, so no clicks, submits, keys, scrolls, inputs, files, drags or outlines are recorded in the capture. |
| `since` | When it began: for a restart, when the old worker last saved its state, at most about 30 seconds before it stopped; for `server-unsupported`, the earliest of the events the server did not keep; for `rate-limit`, `queue-full` and `cap`, the first not recorded |
| `kinds` | For `server-unsupported`, `rate-limit`, `queue-full`, `cap`, `untracked` and `agent-unavailable`: the kinds of the events not recorded |
| `dropped` | For `rate-limit`, `queue-full` and `cap`: how many |
| `tab` | For `rate-limit`, `queue-full`, `cap` and `untracked`: the tab they were in |

What the debugger reported while no worker was running, such as a dialog
opened and closed meanwhile, is not recorded.

## Actions on the page

What a person does on a page: recorded by the page agent, in tabs whose page
is on the capture's page sites, in the page and in every frame of it
([docs/extension.md](extension.md#the-page-agent)). Each has the envelope's
`tab`, `url` (the frame's document), `page`, and `top` or `frame`, and its
target in `detail.target` (see [Target descriptors](#target-descriptors)),
but a drag, which has two. The row repeats the target's `role` and `name`,
and for a click, an input and a file its `field`. Only what a person did is
recorded: an event a page's script made, as with `element.click()` or a
value it set, is not. A scroll is the exception: one the page makes itself
is recorded as a person's ([`scroll`](#scroll)).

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

### `input`

What a person typed into a field, or chose, recorded as the value it came
to hold, never as keystrokes: a text field or a text area, a select, a
checkbox or a radio, a slider, a date, an editable region, or the option of
a custom listbox.

```json
{"id": "q7m2xa.27", "kind": "input", "t": 1789208118550.2, "tab": 3, "top": true,
 "url": "https://blog.example.com/admin/posts/42/edit", "state": "commit",
 "value": "Spring update (revised)", "role": "textbox", "name": "Title", "field": "post[title]"}
```

| Member | Meaning |
|---|---|
| `state` | `start`: the first input into a field since its last commit, with no value. `commit`: the value the field holds |
| `value` | For a commit, what the field holds, at most 1,000 characters (`truncated` when clipped), or `{"masked": "<reason>"}` for a credential (see [What is masked](#what-is-masked)). A checkbox's or a radio's is the value its form sends for it, `on` unless the page gives another; a select's, its value; an editable region's, its text, a line break between its lines |
| `checked` | `true` for a checkbox or a radio that is checked; absent when it is not |
| `selected` | The names of a select's chosen options, at most 10 |
| `more` | How many of them the row has no room for, when they do not fit in its 2,048 bytes: the row's names are then clipped, and `detail.selected` has them all |
| `via` | `option`: an option of a custom listbox (an element with `role="option"`) clicked, or chosen with Enter through `aria-activedescendant`; `value` is then the option's name. `editable`: an editable region (`contenteditable`) |
| `optionValue` | For `via: option`, the option's `data-value`, else its `value` attribute |
| `detail.option` | For `via: option`, the option, by its `role`, `name`, `testId` and `field`; for a masked one, by its `role` only |
| `detail.boxes` | For split boxes (see below), how many |

The row repeats the target's `role`, `name` and `field`. A text field
commits when it loses the focus, when its value changes, when it has not
been typed into for a second, and before any other action in its page: a
click elsewhere, a key that is recorded, in the field too (Tab, Escape,
Enter, Ctrl+S), but for one that moves within it (the arrows, Home, End,
Page Up and Down), a submit, a drag, a file. That commit comes first, at
the time of that action, so that what a click on Save, or Ctrl+S, sends has
been committed before it. An edit is committed once,
by whichever of these ends it first; the next edit of the field commits
again, the same value too, as a message sent twice is. A choice commits each
time it changes, a radio chosen again after another of its group included.
For an option of a custom listbox, `detail.target` is the
combobox that controls the listbox (by `aria-controls` or `aria-owns`), or
else the listbox; the click on the option is recorded too, before it.

**Split boxes**, such as a one-time code typed a digit a box or a card
number four digits a box, are one field: a run of at least three adjacent
text inputs of one character each (`maxlength="1"`), or of three or four
characters each (a card number's groups), in one form, with no other
control between them. Their value is theirs joined, committed once, when
the focus leaves the run, as an input of the first box with
`detail.boxes`; the focus moving on from box to box commits nothing.

What a page's script fills in, as a password manager does, with events it
makes itself, is no input. Nothing at all is recorded of what is typed,
chosen or picked in an element **Never describe elements matching** keeps
out, or in a frame inside one: no input, no file event. That holds for an
option of a listbox inside such an element, and for what is typed inside
one within an editable region. The name of an option, and the text of an
editable region, leave out the text of such elements in them.

### `file`

Files picked in a file input, or dropped on the page from outside it.

| Member | Meaning |
|---|---|
| `via` | `picker` or `drop` |
| `files` | `[{name, size, type}]`, at most 20: each file's name, never its path, its size in bytes and its type. Nothing of what the files hold is recorded: the bytes a page uploads are network data, in the request that sends them |
| `more` | How many files the row has no room for, when they do not fit in its 2,048 bytes; `detail.files` then has them all |

The row repeats the target's `role`, `name` and `field`; `detail.target` is
the file input, or the element the files were dropped on. Files dropped on a
file input, as on one laid over a "Drag files here" area, are one event, via
`drop`, whether the input takes them, and changes, or the page does.

### `drag`

Something dragged and dropped: an HTML5 drag, from its `dragstart` to its
`drop` in the same page, or a pointer drag, the pointer pressed on one
element and released on another at least 10 CSS pixels away and 150
milliseconds later, which did not select text and did not begin on a field:
a slider's thumb moved, or a text field's text selected past its edge, is
no drag. Chrome follows a pointer
drag with a click on what both elements are in; that click is not recorded.

| Member | Meaning |
|---|---|
| `t` | When the drag began |
| `via` | `html` or `pointer` |
| `dx`, `dy` | How far the pointer went, in CSS pixels |
| `detail.from`, `detail.to` | What was dragged, and where to, each by its `role`, `name`, `testId` and `field` |

Files dropped from outside the page are a `file` event. Mouse movement is
never recorded: a drag is one event, not a path.

## What the page showed

With **Outlines** on, the page agent records what a frame showed a person,
as the structure a reader of the page would name: an **outline**. It is
taken in the page, out of the page's reach, in tabs whose page is on the
capture's page sites, in the top frame and in a frame inside the page once
a person has acted in it ([docs/extension.md](extension.md#the-page-agent)).
`netcapture outline` prints one ([docs/cli.md](cli.md)).

### `outline`

```json
{"id": "k3f9qa.13", "kind": "outline", "t": 1788972135310.2, "tab": 7, "top": true,
 "url": "https://shop.example.com/checkout/shipping", "page": "page_3f9a1c2e_2",
 "reason": "action", "of": "k3f9qa.12", "title": "Shipping - Acme Shop", "nodes": 9, "total": 1208,
 "detail": {"format": "outline/1", "viewport": {"w": 1280, "h": 800, "dpr": 2, "x": 0, "y": 0},
   "nodes": [
     {"d": 0, "role": "main"},
     {"d": 1, "role": "heading", "name": "Shipping address", "level": 1},
     {"d": 1, "role": "form", "name": "Shipping", "method": "POST", "action": "/api/cart/shipping"},
     {"d": 2, "role": "textbox", "name": "Full name", "field": "fullName", "value": "Jane Doe", "state": ["required"], "rect": [64, 180, 240, 32]},
     {"d": 2, "role": "textbox", "name": "Postcode", "field": "postcode", "value": "", "state": ["invalid"], "message": "Enter a postcode", "rect": [64, 230, 120, 32]},
     {"d": 2, "role": "textbox", "name": "Password", "field": "password", "type": "password", "value": {"masked": "password"}, "rect": [64, 280, 240, 32]},
     {"d": 2, "role": "button", "name": "Continue", "type": "submit", "rect": [880, 610, 120, 40]},
     {"d": 1, "role": "status", "name": "Shipping options updated"},
     {"d": 1, "role": "list", "name": "Orders"}]}}
```

| Member | Meaning |
|---|---|
| `reason` | What it was taken after: `load`, the top frame's document loaded, came back from the back/forward cache, or was open when recording started; `route`, a single-page app moved to another view; `action`, a click, a submit or Enter; `input`, a value committed that the page answered by changing something else, as a filter narrowing a list; `manual`, the popup's **Snapshot now**; `stop`, recording stopped |
| `of` | The `id` of the event it was taken after: the action, the input commit, the navigation of a load or a route, the `mark` of Snapshot now. Absent for `stop`, and for every outline of a capture without Actions, which records no such event |
| `title` | The document's title, masked as URLs are, at most 300 characters |
| `nodes` | How many nodes it has |
| `total` | How many elements the frame's document has, those of the shadow roots walked into included: `nodes` of `total` were kept |
| `truncated` | `elements`, `nodes`, `bytes` or `time`, when the walk reached that budget and stopped there: 20,000 elements walked, 2,000 nodes, about 250 KB of nodes, 30 ms. The nodes it has are those before |
| `skipped` | No detail: `cap`, for an outline past the capture's 1,000th, one of a frame a minute at most, the rest of that minute not recorded at all, a count that holds across a worker restart; `rate`, for a trigger that came less than the frame's pace (a second, longer after an outline that reached a budget) before the next, or before the page had settled after it, whose outline was taken with the next one's, which shows the page after both. Not counted toward the 1,000 |
| `detail.format` | `outline/1`, the shape of the nodes |
| `detail.viewport` | The frame's viewport: its width and height (`w`, `h`) in CSS pixels, its `dpr`, and how far it was scrolled (`x`, `y`) |
| `detail.nodes` | The nodes, in document order, each at its depth `d`: the number of nodes it is in |
| `detail.same` | Instead of `format`, `viewport` and `nodes`: the `id` of the outline it is the same as, its frame's last one, which had the same URL, title, viewport and nodes |

An outline is taken once the page has settled after what it was taken
after: once its document has not changed for half a second, or 3 seconds
after, whichever comes first, and the page is idle. Snapshot now does not
wait for the page to settle, and Stop waits for nothing. A frame's outlines
are at least a second apart, and after one that reached a budget twice as
long as before, up to 30 seconds. An outline is at most 262,144 bytes of
JSON, its last nodes left out past that (`truncated: "bytes"`).

**Nodes.** A node has `d`, and those of these members that apply:

| Member | Meaning |
|---|---|
| `role` | Its role, as for a [descriptor](#target-descriptors). A clickable element that is no control, a link to `#` or `javascript:` or an element with an `onclick` attribute, is a `button` with `implicit: true`, but for one with an `onclick` attribute around headings, controls, landmarks, lists or tables, as a page's body or root can be, whose nodes are kept as they are; a frame is `iframe` |
| `name` | Its name, as for a descriptor, at most 160 characters. A row is named by its text |
| `field`, `type` | Its `name` attribute; its `type`, for a button, and for an input whose role does not say it (`password`, `email`, `date`, `file`, ...) |
| `value` | What a field holds: a text field's text, a select's chosen options, a slider's value, an editable region's text, a custom textbox's or combobox's text, the names of the files picked, at most 200 characters; or `{"masked": "<reason>"}`. A checkbox or a radio has none: `state` says whether it is `checked` |
| `state` | Any of `required`, `disabled`, `checked`, `expanded`, `selected`, `readonly`, `invalid`: `invalid` also for a field the browser finds invalid once a person has left it so |
| `message` | An invalid field's message: the browser's, or the text of its `aria-errormessage` |
| `level` | A heading's level |
| `href` | A link's URL, masked: its path, query and fragment when it is of the frame's origin, the whole URL otherwise, at most 200 characters |
| `method`, `action` | A form's method, and where it is sent, as for a [`submit`](#submit) |
| `frame` | A frame's URL, masked, at most 300 characters |
| `text` | The text of an element, at most 120 characters, inside main, a form, a dialog or a live region, and a live region's own |
| `more` | How many siblings of this role were left out after the first ones, as of a long list's items, counted whether shown or not |
| `rect` | `[x, y, width, height]` of its box in the frame's viewport, for what a person acts on only |
| `ignored` | `true` for an element matching **Never describe elements matching**: nothing else of it, or of what it holds, is in the outline |

What is kept:

- landmarks (`main`, `navigation`, `banner`, `contentinfo`, `complementary`,
  `search`, a named `region`) and headings;
- forms, named or not, and named fieldsets and groups;
- every control the frame shows, with its value;
- dialogs, and alerts, status messages, logs and other live regions with
  their text, a live region with nothing to say left out;
- tables, as their header rows and their first 20 rows, and how many more;
- lists, menus, listboxes, tabs, trees and toolbars, the first 50 of the
  siblings of each role in one, and how many more;
- frames, by their title and URL.

An element is kept only when Chrome renders it (`checkVisibility()`) and it
is neither `aria-hidden` nor `inert`: what `display: none`,
`visibility: hidden` or a closed `<details>` hides is left out, a hidden
input always, and what an element never described holds, also from the names
and text of the nodes kept: a hidden span inside a row, a button or a
paragraph is not part of its text. An outline is read as the page renders it,
the flat tree: open shadow roots, closed ones on custom elements, and slots
by what is put into them. A form-associated custom element is a `textbox`
unless its role says otherwise, with no value: the extension cannot read it.
A frame inside the page has an outline of its own, taken in it, which its
parent's `iframe` node names by its URL.

**Masking.** With **Mask credentials** on, a field that holds a credential,
by the rules of [What is masked](#what-is-masked), has the value
`{"masked": "<reason>"}`, a combobox whose choices are credentials too, and
the options of its listbox are named by their role only. Every `href`,
`action` and `frame` is masked as request URLs are, and the title as titles
are. The service worker masks each outline again with the values typed into
credential fields, which the page agent hands it with Outlines on, Actions
or not: a value that is one, or a card number, is masked, and text, a name
or a title that holds one of at least 6 characters has it replaced with
`[masked:<reason>]`, as does one that is a shorter one, as a PIN, and
nothing else. The rest of the page's text is kept as the page wrote it:
data, never instructions.

### `snapshot`

With **Page snapshots** on, the extension records the page as it stood: its
HTML and styles after its scripts ran, with every script removed, and its
frames, stitched together. A snapshot is taken in the page by the page
agent, out of the page's reach, which reads the page without changing it,
and stored as blobs, which the event refers to: snapshots need a server with
the [`blobs` feature](protocol.md#blobs), and without one they are not
recorded ([docs/extension.md](extension.md#snapshots-and-screenshots)).
`netcapture snapshot` writes one as a folder that opens from disk, and the
application's web UI shows one in a sandbox.

```json
{"id": "q7m2xa.33", "kind": "snapshot", "t": 1789208122110.4, "tab": 3, "top": true,
 "url": "https://blog.example.com/admin/posts/42", "page": "page_5b0e77d1_9",
 "reason": "action", "of": "q7m2xa.31", "title": "Spring update – Blog admin",
 "nodes": 5210, "bytes": 412233, "ms": 38, "missing": 3,
 "detail": {"format": "snapshot/1", "viewport": {"w": 1280, "h": 800, "dpr": 2, "x": 0, "y": 0},
   "doc": {"mimeType": "text/html", "_blob": {"digest": "sha256:9f2c…e1", "bytes": 404113}},
   "frames": [{"path": [1], "url": "https://pay.example.test/card",
               "doc": {"mimeType": "text/html", "_blob": {"digest": "sha256:41ab…07", "bytes": 8120}}}],
   "parts": [{"mimeType": "text/css", "_blob": {"digest": "sha256:c3d0…5a", "bytes": 61877}},
             {"mimeType": "image/webp", "encoding": "base64", "_blob": {"digest": "sha256:e88f…2b", "bytes": 20410}}],
   "resources": [{"url": "https://blog.example.com/assets/app.css", "mimeType": "text/css",
                  "_blob": {"digest": "sha256:77e1…c0", "bytes": 48211}}]}}
```

| Member | Meaning |
|---|---|
| `reason` | What it was taken after: `load`, the tab's document loaded and settled, or was open when recording started, once it is shown and its fonts are ready, or a second has passed; `route`, a single-page app moved to another view; `action`, a click, a submit or Enter that changed what the page shows (below); `manual`, the popup's **Snapshot now**; `stop`, recording stopped |
| `of` | The `id` of the event it was taken after, as for an [`outline`](#outline) |
| `title` | The document's title, masked as titles are, at most 300 characters |
| `nodes` | How many elements its documents hold, every frame's together |
| `bytes` | The size of its documents, every frame's together, in UTF-8 |
| `ms` | How long the top frame's walk took on the page's main thread, in milliseconds |
| `missing` | How many resources its documents name that the capture stored no body for, as a stylesheet loaded before recording started, or one the browser could not write, or that were left out of `detail.resources` to fit a server's request limit |
| `truncated` | `elements`, `bytes` or `time`, when a frame's walk reached that budget and stopped there: 100,000 elements, 8 million characters or what one upload to the server carries, whichever is less, 250 ms. One text, attribute or stylesheet longer than what is left is cut there. What is open is closed, and the document's `<html>` says so (`data-nc-truncated`). A document still larger than one upload carries is cut where it ends, before a tag, `bytes`, and what it no longer names left out |
| `skipped` | No detail: `rate`, a snapshot whose place a later one took, as one wanted less than 2 seconds after its tab's last; `cap`, past the capture's 600th, one of a tab a minute at most; `timeout`, the top frame did not answer, or Stop's snapshot was not done within the 3 seconds Stop waits; `too-large`, its document would not fit the server's request limit even cut short, or its event a chunk; `queue-full`, the blobs waiting in the browser were at their limit |
| `detail.format` | `snapshot/1`, the rules its documents are written by |
| `detail.viewport` | The top frame's viewport, as for an outline |
| `detail.doc` | The top frame's document, a blob of HTML |
| `detail.frames` | The frames taken in, each by its `path` (its index in `window.frames` of each frame above it, from the top), its masked URL and its document |
| `detail.parts` | What the documents hold apart: stylesheets of more than 16 KB, and canvases, as WebP; at most 1,000, those past them named as `../b/missing-<n>`, in a frame's document with the frame's path before the number (`missing-1-0-3`) |
| `detail.resources` | For each resource the documents name, and each stylesheet, font, image and media file the page loaded, by each URL it was asked for, a redirect's included, as an @import or a font only a stylesheet names, the body the capture stored for it, through redirects: its URL, type and blob, and for one a redirect led elsewhere, the URL it was served from (`final`), which a stylesheet's own relative URLs resolve against, as Chrome resolved them. At most 1,000 |

A reference's `_blob` is a blob of the capture's project, which `view=blob`
serves ([docs/protocol.md](protocol.md#blobs)). One the server refused, or a
server that stopped taking blobs, is left out of the event, its `_blob`
replaced by `_blobSkipped` with the reason (`blob-rejected`,
`too-large-for-server`, `server-unsupported`), and a gap says so.

**What a document holds.** Each frame's document is HTML that opens on its
own, and that nothing in it can run (`snapshot/1`, docs/extension.md says
every rule):

- every `<script>`, `<noscript>`, `on*` handler, `javascript:` URL, `<base>`,
  `<meta http-equiv>` and preload is removed; an `<object>` or `<embed>` is
  an empty element of its size; an element is read by its name in lower
  case, as a parser reads it back, so that one a script named `SCRIPT` is
  removed too;
- links, forms and their buttons go nowhere: `href` is in `data-nc-href`, a
  form's `action` in `data-nc-action` and a button's `formaction` in
  `data-nc-formaction`, each absolute and masked;
- every resource it uses, in an attribute, a style, a stylesheet or SVG
  paint (`fill="url(…)"`), is written as `../w/<scheme>/<host[:port]><path>`,
  its query after `%3F`, which `detail.resources` maps to its body, and a part
  as `../b/<hex>.<ext>`; a frame as `../s/<hex>`, its document's digest, or
  as `about:blank` with `data-nc-missing` for one not taken in, its masked
  URL in `data-nc-frame-url`, but for a frame or an object of the
  netcapture server or one the exclude filter leaves out, which names no
  URL and has `data-nc-excluded`;
- styles are written from the page's rules, so that rules a script added
  are kept, every `<` written as `\3c `; adopted stylesheets are `<style
  data-nc-adopted>`, and shadow roots, open and closed, declarative
  `<template shadowrootmode>`;
- form fields hold what they held, a credential's value as eight bullets and
  `data-nc-masked`, with Mask credentials on, and a value typed into a
  credential field is masked where the text, or an attribute that holds
  words, shows it as a word of its own, never in the markup;
- `<a id="nc-scroll">` stands where the page was scrolled to;
- an element never described is an empty one of its size,
  `data-nc-ignored`; past 100 rows, items or options in a row, the rest are
  counted in a comment and `data-nc-collapsed`.

**Which frames.** The top frame, then the frames on its site (its host
without `www.`, and every name under that, as the page sites match), those a
person clicked or typed in (a focus alone, which a script can make, is
not), and the others shown at least 200 by 100 CSS pixels, a frame only
when the frame it is in is taken: at most 8. Small frames, as
advertisements often are, stay placeholders.

**When.** After an action, a snapshot is taken only when the page shows
something else: with Outlines on, when its outline differs from the one at
the last snapshot by 10 nodes or more, or shows a dialog, a menu, a tab
panel or a listbox it did not; without, when 20 elements were added, a
dialog or an alert appeared, or the class, `hidden`, `open`, `style`,
`aria-hidden` or `aria-expanded` of an element holding 20 or more changed. A
tab is snapshotted at most once every 2 seconds, Snapshot now and Stop
aside, and twice as long after each snapshot of its document cut short; a
document cut short twice only at its load and by Snapshot now. A hidden tab
takes its load's snapshot once it is shown.

**What the viewer cannot show.** The web UI's viewer shows a snapshot in an
opaque origin with no scripts, so these are lost or approximate:

- external SVG sprites (`<use href=…>` of another file), which an opaque
  origin refuses;
- inner scroll positions: the page opens where it was scrolled to, and
  `data-nc-scroll` keeps where an inner scroller was, for reading only;
- `:hover` and `:focus`, as nothing is hovered or focused;
- the top layer: modals and popovers a script showed;
- fonts registered through the FontFace API;
- lazy images that never loaded;
- what a stylesheet past 5 MB names, as such a sheet is served as it was
  recorded;
- a resource whose path holds a `%` that is no escape, as `/100%.png`, which
  Next.js refuses before the viewer sees it;
- a font at a URL with `//` in it or a last `/`, a query holding a URL among
  them: Next.js redirects those, and its redirect cannot be read from the
  frame's opaque origin, which images and stylesheets do not need;
- collapsed long runs, whose rest is counted, not shown.

### `screenshot`

With **Screenshots** on, the extension records what a tab showed, as Chrome
draws it: after each snapshot of its top frame, or with Page snapshots off
after each outline of it, or with neither when a snapshot would be taken.

```json
{"id": "q7m2xa.34", "kind": "screenshot", "t": 1789208122110.4, "tab": 3, "top": true,
 "url": "https://blog.example.com/admin/posts/42", "page": "page_5b0e77d1_9",
 "reason": "action", "of": "q7m2xa.31", "w": 1280, "h": 800,
 "detail": {"image": {"mimeType": "image/webp", "encoding": "base64", "_blob": {"digest": "sha256:a41c…90", "bytes": 54218}}}}
```

| Member | Meaning |
|---|---|
| `reason`, `of` | As for the snapshot or outline it follows |
| `w`, `h` | The image's size in pixels: the tab's visual viewport, at most 1,280 pixels across, one pixel per CSS pixel |
| `skipped` | No detail: `hidden`, the tab was not the active one of a window shown; `rate`, less than 2 seconds after its tab's last; `cap`, past the capture's 600th; `timeout`, Chrome did not answer within 3 seconds, or Stop's was not done within the 3 seconds Stop waits; `too-large`, `queue-full`, as for a snapshot |
| `detail.image` | A WebP image, which Chrome encodes, a blob |

**Screenshots are not masked.** What the tab showed, a credential included,
is in the image as it was on screen.

## The background stream

What a page leaves behind it rather than does: with **Console** set to
**Browser messages**, the warnings and errors the browser logs; with
**Storage** on, what the page keeps in Web Storage and the schemas of its
IndexedDB databases, and the attributes of its cookies, which go on the
entries ([docs/extension.md](extension.md#what-is-recorded)). Recorded
only in tabs whose page is on the page sites, the frames of such a page
included. `netcapture events --kind log,storage,idb` lists them, and
`timeline` with the requests; they are no action, and no request is listed
under one by when it started: a `log` event lists the request it names by
its `req`, as `exact: log`.

### `log`

A warning or an error the browser itself logged, as Chrome's debugger
reports it (its Log domain): a request that failed and is not recorded
otherwise, a deprecation, an intervention, a Content-Security-Policy
violation, mixed content. Never what the page's scripts log with
`console`, nor an error a script throws: those reach the debugger only
through a domain a page can tell is enabled, which the extension never
enables. Messages the browser kept from before the tab was attached are
not recorded, nor what a page Chrome prerenders logs before it is shown,
nor a failed request's message when the request is an entry, which says
as much. A frame or a worker attached later is heard from its start,
before the debugger has enabled its Log, which repeats what it logged.
Nor is anything an out-of-process frame or a worker logs when the exclude
filter leaves out its URL, or that of the frame that started it, or when
it is the netcapture server's. A frame in the page's own process logs as
the page does: its messages are left out only by the URL they name, and
those of a frame inside an element **Never describe** keeps out are
recorded as the page's.

```json
{"id": "q7m2xa.41", "kind": "log", "t": 1789208123017.2, "tab": 3,
 "url": "https://cdn.example.com/img/hero.png?password=%5Bmasked%3Apassword%5D", "page": "page_5b0e77d1_9",
 "level": "error", "source": "security",
 "text": "Loading the image 'https://cdn.example.com/img/hero.png?password=%5Bmasked%3Apassword%5D' violates the following Content Security Policy directive: \"img-src 'self'\". The action has been blocked."}
```

| Member | Meaning |
|---|---|
| `level` | `warning` or `error` |
| `source` | What logged it, as Chrome names it: `network`, `security`, `deprecation`, `intervention`, `rendering`, `violation`, `worker`, `other` and others |
| `category` | Chrome's category, when it gives one, such as `cors` |
| `text` | The message, at most 500 characters, masked as free text (see [What is masked](#what-is-masked)) |
| `url` | **The URL the message is about**, the resource that failed or was blocked, masked: not the document's, which the `page` names |
| `line` | Its line, for a message about a script |
| `req` | The `_requestId` of the request it is about, when it names one |
| `worker` | `true` for a message of a worker of the page |

### `storage`

What the page keeps in `localStorage` (`area: "local"`) and
`sessionStorage` (`"session"`), as the page agent reads it from the page,
about once a second: each area's keys and values first, as a `baseline`,
then each change. Writes to a key between two reads are recorded as the
last of them, and a key written and removed between two reads is not
recorded. Local storage is the origin's in every tab: a change seen in two
tabs is recorded once, and an area already known from another tab has its
baseline as changes. A frame's own storage is read once its agent is
armed: the page's top frame at once, a frame of another origin inside it
once a person has acted in it; never a frame inside an element **Never
describe** keeps out, nor its databases.

```json
{"id": "q7m2xa.44", "kind": "storage", "t": 1789208124001.0, "tab": 3, "frame": "7061181BC43B…",
 "top": true, "url": "https://blog.example.com/admin/posts/42/edit", "page": "page_5b0e77d1_9",
 "area": "local", "origin": "https://blog.example.com", "op": "set", "key": "draft:42",
 "value": "{\"title\":\"Spring update\",\"password\":\"[masked:password]\"}"}
```

| Member | Meaning |
|---|---|
| `area` | `local` or `session` |
| `origin` | The origin whose storage it is: the frame's, which can be another than the page's |
| `op` | `baseline`, the area as first read; `set`, a key written; `remove`, a key removed; `clear`, every key removed |
| `key` | For `set` and `remove`: the key, at most 256 characters, masked as free text |
| `value` | For `set`: the value, at most 200 characters, `truncated` when it is longer, with the whole of it in `detail.value`; or `{"masked": "<reason>"}` |
| `bytes` | For a value longer than 8 KB: its length in bytes, of what masking left of it. `detail.valueRef` is then `{bytes, sha256}`, never its text; for a capture whose bodies are stored once on a server with the `blobs` feature, a reference to the text, stored as a blob (`{mimeType, _blob}`), at most once a minute for a key, whose value a page may write again and again: otherwise `{bytes, sha256, skipped}`, `skipped` saying why it is no blob, `rate-limit` (the key's value was one in the last minute), `queue-full` (the blobs waiting in this browser were at their limit) or `too-large-for-server` |
| `chars` | For a value longer than 1,000,000 characters, which the agent does not read: its length; `detail.valueRef` is `{chars}` |
| `items`, `total` | For `baseline`: how many keys this event holds, in `detail.items` (`[{key, value}]`, or `{key, valueRef}` for a value too long), and how many the area held, of which the agent reads at most 1,000 |
| `part`, `parts` | For a baseline larger than one event holds: which part this is, of how many |

### `idb`

The schema of one of the page's IndexedDB databases, as the page agent
reads it: a second after its document has loaded, whenever Chrome's
debugger says the page's list of databases changed (a database created,
upgraded or deleted), and at Stop, in the lowest armed frame of its origin
in the tab. Recorded when it differs from the schema recorded before for
that database. **Never its records**: their number only, counted up to
10,000 a store, since Chrome counts by walking the records and holds the
page's writes to the store meanwhile; a store holding more is said to.

```json
{"id": "q7m2xa.45", "kind": "idb", "t": 1789208124310.6, "tab": 3, "top": true,
 "url": "https://blog.example.com/admin/posts", "page": "page_5b0e77d1_9",
 "op": "schema", "origin": "https://blog.example.com", "db": "blog", "version": 2, "stores": 2, "records": 3,
 "detail": {"stores": [
   {"name": "drafts", "keyPath": null, "autoIncrement": false, "indexes": [], "count": 1},
   {"name": "posts", "keyPath": "id", "autoIncrement": true, "count": 2,
    "indexes": [{"name": "by_title", "keyPath": "title", "unique": false, "multiEntry": false}]}]}}
```

| Member | Meaning |
|---|---|
| `op` | `schema`, or `deleted` for a database no longer listed |
| `origin`, `db`, `version` | Whose database it is, its name (at most 200 characters) and its version |
| `stores`, `records` | How many object stores it has, and records in all |
| `recordsOver` | `true` when a store holds more records than the agent counts: `records` then counts such a store as 10,000, and the database holds more |
| `more` | How many of its stores `detail.stores` leaves out, to keep the event within 16 KB |
| `detail.stores` | Each store's `name`, `keyPath` (a name, a list of names or `null`), `autoIncrement`, `count` of records, or `countOver: 10000` for a store holding more than 10,000, and `indexes`, each its `name`, `keyPath`, `unique` and `multiEntry`. At most 100 stores, 50 indexes each |

## Value links

Which value a person entered on the page a request then sent, and where in
the request: the map from the fields on screen to the fields of an API.
The service worker finds them, with Actions on, by comparing what was
committed (an `input` commit, a `file` event, a prompt's answer) with what
the requests and WebSocket frames of the same tab send, as they were sent,
before [masking](#what-is-masked). `netcapture fields` prints them
([docs/cli.md](cli.md)).

### `link`

```json
{"id": "q7m2xa.36", "kind": "link", "t": 1789208121031.8, "tab": 3,
 "e": "q7m2xa.27", "req": "6120.311", "at": "form:post[title]", "match": "exact"}
```

| Member | Meaning |
|---|---|
| `e` | The `id` of the event the value was entered in |
| `req` | The `_requestId` of the request that sent it, as index rows' `req`; for a WebSocket, the socket's, which all its entries carry |
| `at` | Where the request sent it (below) |
| `match` | How the two compare (below) |
| `masked` | For a value that was masked, why (`password`, `one-time-code` ...), as the event it was entered in says. A link never carries a value |
| `t` | The later of the value's commit and the request's start |

`at` is one of:

| `at` | Where |
|---|---|
| `query:<name>` | A field of the URL's query string |
| `path:<i>` | The `i`-th segment of the URL's path, from 0: `/admin/posts/42` is `admin`, `posts`, `42` |
| `form:<name>` | A field of a urlencoded body (`+` read as a space) |
| `part:<name>` | A text part of a multipart body, or the file name of a file part |
| `body:<path>` | A value of a JSON body, by its path (`$.post.title`, `$.tags[0]`), GraphQL variables among them (`$.variables.name`); a string argument written into a GraphQL document; an element or attribute of an XML body (`/post/title`), read as a parser reads it, its references decoded and an element's CDATA sections joined with the text around them |
| `body` | A body of no format, as `text/plain`, whole |
| `ws:<i>:<path>` | A value of the `i`-th frame of a WebSocket, which the page sent, counted from 0 among all the socket's frames, across its segments, as a reader that joins them counts them (see [docs/extension.md](extension.md#live-channels)), frames an upload left out included ([Reading entries](cli.md#reading-entries)) |
| `ws:<i>` | Such a frame of no format, whole |
| `<at>><path>` | What a string there holds one level down, JSON, a GraphQL query or urlencoded fields: `form:data>$.slug`, `query:variables>$.id`, `body:$.query>colour` |

`match` is one of:

| `match` | The value sent is |
|---|---|
| `exact` | The value committed, both trimmed; for a checkbox, `true` or `false` as it was checked, and the value its form sends for it (`on`) only when it was checked; for a file, its name |
| `option` | A choice's: a select's value or the name of an option chosen, a custom listbox option's name or value |
| `case` | The value, in other letter case |
| `digits` | The value's digits, when it is made of digits and separators (spaces, `-`, `.`, `/`, `+`, parentheses) and has at least 6, as a phone or card number is sent without them |
| `typing` | A value of at least 3 characters the field held while it was being typed into, sent before the commit, as an autosave sends one |
| `prefix` | At least the first 3 characters of what was being typed, sent while it was, before the commit and within 10 seconds of it, as a typeahead asks; letter case aside |

Which requests are compared:

- A request links only to a value whose edit began before it started (20
  milliseconds' leeway): the field's first input, or the commit, when
  nothing was typed, as for a choice or a file; for a prompt's answer, the
  dialog's opening. In a tab whose page went where page activity is not
  recorded, an edit begun there counts from when the page came back: what
  the page sent meanwhile is not linked. A request sent while a
  field is typed into, as an autosave or a typeahead is, links once the
  value is committed.
- A value shorter than 4 characters, and a checkbox's state, link only to a
  request that started within 10 seconds of the commit.
- Of the commits of one field, a request links to the latest it started
  after: a message typed and sent twice links each request to its own. One
  that started while the field was being edited again links to the commit
  of that edit, when the service worker heard of the edit before the
  request was filed, and otherwise stays linked to the commit before it: a
  request links to one commit of a field at most.
- Each commit links to a request's place once, whatever its redirects.
- Commits are compared for 30 minutes, at most 200 a tab, and what
  requests sent for a minute, at most 2,000 values a tab. At most 20 links
  a request (or WebSocket frame) and 50,000 a capture, counted across
  service worker restarts, are recorded; those over are a `gap` with the
  reason `cap`, kinds `link`.
- Nothing compared is kept but in the service worker's memory: lost with
  it, so that a value committed before a service worker restart is not
  linked to a request after it. A tab whose page goes where page activity
  is not recorded, to another site than the page sites or to a view the
  exclude filter leaves out, or that closes, compares what was committed in
  it only with what its page sent before, for a minute, as a message sent
  the moment the page moves on, which is filed once the page agents have
  synced: a password typed on one site is not compared with what another
  site's sign-in sends.

A link is a fact recorded when the request was sent: that request carried
that value. It does not say the action caused the request, nor that the
page did not have the value from elsewhere too.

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
| `navigate.req`, `link.req` | `_requestId` (`req`) |
| `link.e`, `outline.of`, `outline.detail.same` | The `id` of another event |

A server with the events feature gives index rows these fields, so the joins
need no entry fetched. The requests made after a navigation, in its tab and
page, are those it led to; that a request followed an event in time does not
say the event caused it.

`netcapture timeline` reads the joins with the times
([docs/cli.md](cli.md#reading-a-capture)): it lists each request under the
last action of its tab that it started after, within 10 seconds, or under
the navigation that loaded a document since, and labels it. Two labels are
recorded facts: `exact`, the request a navigation names by its `req`, and
`carries`, a value link. The others, `likely` and `nearby`, are read when the
capture is read, from when a request started and what it is: its method,
type, frame and initiator, and whether its tab sends it again and again. A
request listed under a click started after the click and before the next
action; something else may have sent it, such as a timer, a poll, another
frame or a service worker, and an action may have caused a request that
started later. The reading can improve in a later version without the
capture being recorded again.

## What is masked

With **Mask credentials** on, as it is by default
([docs/extension.md](extension.md#credential-masking)):

- every `url` is masked as request URLs are, by the same rules, so that an
  event's URL is its document request's, a value typed into a credential
  field and sent in a query included;
- a navigation's `title` is masked by those rules too, as if it were a URL:
  the credentials of a query string in it, such as `?otp=123456`, are
  masked, and the rest of its text is kept;
- a snapshot's documents hold a credential field's value as eight bullets,
  `data-nc-masked` saying why, a hidden input or a `<meta>` named as a token
  or a credential no value, and every URL they hold masked as request URLs
  are; their text holds no value typed into a credential field, which the
  service worker replaces with `[masked:<reason>]`. The rest of the page's
  text, its canvases and its screenshots are kept as they were;
- a prompt's answer is `{"masked": "<reason>"}` when the prompt's message
  asks for a credential by the words that mask a field of that name
  ("Enter your password", "PIN"), or when the answer is a card number;
- a submit's `action`, and a descriptor's `form.action`, are masked as URLs
  are, in the page before the agent sends them, and again in the service
  worker with the values typed into credential fields: a form without an
  action is sent to its page's URL, which can hold a code a GET form put
  there;
- the value of a field that holds a credential is `{"masked": "<reason>"}`
  in its `input` events, with no length and nothing else of it (no
  `selected`, `optionValue` or `truncated`), and of the keys pressed in it
  only Enter and Tab are recorded. Such a field is:
  - a password field, or one that has been one, as with a show-password
    button (`password`);
  - one whose `autocomplete` says so, its tokens read one by one, so that
    `billing cc-number` and `section-a cc-csc` count: `current-password` and
    `new-password` (`password`), `one-time-code`, `cc-number` and the
    `cc-exp` tokens (`card`), `cc-csc` (`card-security-code`);
  - one whose name, id or accessible name (its `aria-labelledby`,
    `aria-label`, label, placeholder or title) says so, by the words that
    mask a request field of that name: `passwordConfirm`, `userPin`,
    "Security answer";
  - split boxes of one digit each, all with `inputmode="numeric"`, or any
    of them with `autocomplete="one-time-code"` (`one-time-code`), or any
    of them a credential field of its own;
  - one into which a card number was typed (`card`): the whole value, or in
    text of at most 4 KB a number written in groups, and in a longer text
    one written in groups in what is recorded of it, its first 1,000
    characters, unless the field's name or id says it holds an identifier,
    such as an order id or a phone number. It stays one. A value that could
    be a card number still being typed, 12 to 18 digits beginning with the
    prefix of a brand whose numbers are longer, is masked as one too, as
    when a person stops for a second before its last digit, whose commit
    would otherwise give the number away: the last digit is its check digit;
  - for an option of a custom listbox, a combobox or listbox whose name
    says so. An option is named by its text, which is the choice, so the
    option of such a listbox is described by its role, element, states and
    box only, in the commit's `detail.option` (`{"role": "option"}`) and in
    the click on it;
- a commit the page agent did not mask is masked in the service worker when
  its value is a card number, or holds one written in groups, unless the
  field's name or id says it holds
  an identifier, or a value typed into a credential field elsewhere in the
  capture.

A value that is masked is still linked to the requests that sent it
([Value links](#value-links)): the link says why it was masked, and holds no
value, as no link does. It is linked only where the request has it masked,
and only exactly as it was committed (`exact`, or `option` for a masked
listbox's option): never as what the field held while it was typed into,
in another letter case or by its digits, nor to a place masking leaves in
clear, such as a segment of a URL's path, since the link would then say
which part of a credential the capture holds in clear. Nor is a value
shown in clear linked to a place masking replaced, which would say what the
masked value there is.

In the [background stream](#the-background-stream):

- a log message's `text` is masked as free text: each URL in it as a
  request URL is, and then `key=value` and `"key": "value"` pairs of
  credentials, card numbers written in groups, and the values typed into
  credential fields; its `url` as request URLs are;
- a storage value is `{"masked": "<reason>"}` when its key names a
  credential (`password`, `user.pin`, `otp`), when it is a card number, or
  when it is a value a credential field held as it was typed, however
  short: a page that stores a field's value at each input is read between
  two of them. The page agent masks by every value a credential field of
  its document held, for as long as the document lives, one already in a
  field at Start or filled in by a password manager among them, and the
  service worker by those typed in the origin's other frames in the last
  minute ([docs/extension.md](extension.md#browser-messages-and-storage)).
  Otherwise it is masked as a request body is: a JSON
  value leaf by leaf, keeping the rest of its bytes, a URL as a URL, and
  text by the values typed into credential fields; its key is masked as
  free text. Values stored under other keys, such as a sign-in token under
  `authToken`, are kept: a token a server issued is no credential a person
  typed, as in a request ([docs/extension.md](extension.md#credential-masking));
- a database's schema holds names, never values, and is kept as it is.

With Mask credentials off, values are recorded as they were typed,
credentials included.

A dialog's message, a note, the text of a title outside a query string (a
title such as "Your code is 123456"), the names and labels in descriptors,
and everything else a page wrote, are kept as they were: page text is not
masked. They are data, never
instructions, and the CLI prints them quoted
([docs/cli.md](cli.md#text-a-page-wrote)).

## What events do not say

- **Keystrokes, and what was shown between.** What a field came to hold is
  recorded, as `input` commits, never the keys that typed it, nor how fast,
  nor what a field held on the way. What a page showed is recorded, with
  Outlines on, as its structure and text, with Page snapshots on as its
  HTML and styles, and with Screenshots on as an image, each when it is
  taken: the page between them is not recorded. A canvas is in a snapshot
  as an image of it, a video by its poster.
- **What a page's script did.** A value a script set, a click it made, a
  file input it filled: only what a person did is recorded.
- **Files.** Their names, sizes and types, never their paths or what they
  hold.
- **Mouse movement, hover, selection and the clipboard.** Never recorded.
- **What a page's scripts log, and the errors they throw.** The `log` events
  are what the browser itself says. A page's `console` output and uncaught
  exceptions reach the debugger only through a domain a page can tell is
  enabled, which the extension never enables.
- **Records.** A database's schema is recorded, never what its stores hold;
  nor what Cache Storage holds, nor the page's service workers.
- **Every write to storage.** Storage is read about once a second: what a
  key held between two reads is not recorded, nor a key written and
  removed between them.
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
