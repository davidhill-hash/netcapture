// The page agent: what a person does on a page, recorded from inside it.
// A content script in the extension's isolated world, which page scripts
// cannot see or reach, run in every frame (cross-origin, about:blank and
// srcdoc frames too) after mask.js and page/describe.js. It records clicks,
// form submits, keys, scrolls, what is typed or chosen, files picked or
// dropped, and drags, each with a description of its target
// (page/describe.js), and sends them to the service worker, which makes the
// events (page.js). docs/extension.md describes it, docs/events.md the
// events.
//
// It does nothing until the worker arms it:
//
//   1. Loaded, it listens for the worker's messages, and a subframe, which
//      cannot tell what page it is in, also for its first trusted
//      pointerdown, keydown or focusin. A top frame says hello at once; a
//      subframe on that first interaction, which it records and keeps until
//      it hears back, and drops when the worker turns it away.
//   2. The worker arms it only in a tab it records, on a page of the
//      capture's page sites, in a frame neither excluded nor the netcapture
//      server's, while a page stream that needs it is on. Otherwise it stays
//      dormant, and says hello again when the worker asks (`recheck`).
//   3. Armed, it listens on window, in the capture phase, passively, and
//      opens a port to the worker. It never calls preventDefault, and an
//      event the page made (isTrusted false) is never an action.
//
// The worker disarms it when the tab is let go, leaves the page sites, or
// recording stops, and whenever its port says hello again and is refused.
// An agent orphaned by an extension reload, whose chrome.runtime.id is
// gone, takes itself apart in its next listener call; one injected again
// into a frame that has a live agent leaves that one in place.
//
// Typed values are recorded as values, never as keystrokes: an input event
// starts when a field is first typed into, and commits its value when it
// changes, loses the focus, has been left alone for a second, or before
// any other action, a key recorded in it included, but for one that moves
// within it (the arrows, Home, End, Page Up and Down). Keys are only the
// named ones (Enter, Tab, the arrows ...) and chords with Ctrl or Meta, and
// in a field whose value is a credential only Enter and Tab. With Mask
// credentials on, the value of such a field (a password, a one-time code, a
// card number ...; see fieldReason() and its kin in page/describe.js) is
// {masked: reason} before it leaves the page. The service worker still gets
// it, as a live value, in memory only, to mask the network data that
// carries it (see page.js and mask.js): the agent reports the value of the
// field being edited at each input for a credential, by what the field is
// called, what it held, or, but in an editable region, what it holds,
// before the page's own listeners can send it, and at most every 250 ms
// otherwise, and before each action; on each submit, and each click and
// Enter in a form, the values of the credential fields of that form, which
// a password manager may have filled in with events of its own; and on a
// paste or a drop of text into a credential field, what it brings, at once,
// and the field and its form again once the page's own listeners have run,
// which may have spread it over split boxes. The worker masks what a page
// sent once the agent has answered a sync, after the values it sent before
// and a credential's still waiting, as the port keeps its order. An input
// names its field by the id its live values carry (`f`), so that the worker
// can compare what was typed, a credential's too, with what requests send
// (value links, links.js); the id names nothing in the page.
//
// With Outlines on, it also takes outlines of its frame (page/outline.js):
// in a top frame once its document has loaded, or come back from the
// back/forward cache (`load`), after a route change the worker reports
// (`route`), after a click, a submit or Enter (`action`), after a commit
// that the page answers by changing something else (`input`), when the
// popup's Snapshot now asks (`manual`), and at Stop (`stop`); a frame
// inside the page only once a person has acted in it, since it is armed
// only then. After a trigger it waits for the page to settle, 500 ms
// without a change to the document or 3 s at most, and then for the page
// to be idle, and takes at most one a second, longer after an outline that
// reached a budget; a trigger whose outline is taken with a later one's is
// said to be skipped for the rate. Each action it sends has a name of its
// own (`a`), which an outline that follows it gives as `of`. With Outlines
// alone, without Actions, it records no action: only the load, route,
// manual and stop outlines, and the live values of credential fields,
// which mask them.
//
// With Snapshots on, a top frame also asks the worker for a snapshot once
// its page has settled after a load (once it is shown, and its fonts are
// ready or a second has passed), a route change, or an action that changed
// what it shows: with Outlines on, an outline that differs from the one at
// the last snapshot by 10 nodes or more, or shows a dialog, a menu, a tab
// panel or a listbox it did not; without, 20 elements added, a dialog or an
// alert, or a class, hidden, open, style, aria-hidden or aria-expanded
// change to an element holding 20 or more. The worker then surveys the
// tab's frames (snapInfo()) and has each chosen frame serialize itself
// (snapshot(), page/snapshot.js), through chrome.scripting, which reaches a
// frame whether its agent is armed or not, and never through the page.
//
// With Storage on, it reads its frame's localStorage and sessionStorage and
// the schemas of its origin's databases (page/storage.js), which Chrome's
// debugger cannot reach: a baseline once its port is armed, then what
// changed, about once a second, as the page is hidden or goes, and at
// Stop; the schemas a second after its document has loaded, when the
// worker says the list of databases changed, and at Stop, in the lowest
// armed frame of its origin in the tab alone. It hooks nothing, so the
// page cannot tell. The worker masks and
// records them (activity.js). With Storage alone, it records no action:
// only those, and the live values of credential fields, which mask them.

(function (root) {
  'use strict';

  const NAMESPACE = '__netcapture';
  const existing = root[NAMESPACE];
  if (existing && typeof existing.alive === 'function') {
    let live = false;
    try {
      live = existing.alive();
    } catch {
      live = false;
    }
    if (live) {
      // Injected again into a frame whose agent is alive, as after a worker
      // restart: that one carries on, and is told to reconnect now.
      existing.nudge?.();
      return;
    }
    try {
      existing.dispose?.();
    } catch {
      // An orphan's context can fail anything.
    }
  }

  const describe = root.netcaptureDescribe;
  const mask = root.netcaptureMask;
  const outliner = root.netcaptureOutline ?? null;
  const snapshotter = root.netcaptureSnapshot ?? null;
  const storageReader = root.netcaptureStorage ?? null;
  if (!describe) return;

  const PORT_NAME = 'netcapture-page';
  /** How long scrolls wait to go with the next actions, in milliseconds. */
  const BATCH_MS = 250;
  /** Waits before each attempt to reach the worker again after the port dropped. */
  const BACKOFF_MS = [500, 1000, 2000, 5000];
  /** What is kept while the worker cannot be reached; what is over is a gap. */
  const BUFFER_ITEMS = 200;
  const BUFFER_CHARS = 512 * 1024;
  /** A scroller's position is sent at most once in this long. */
  const SCROLL_MS = 1000;
  /** How long a pointerdown's target stands for the click it begins. */
  const POINTER_MS = 5000;
  /** Samples kept per listener for stats(), the most recent. */
  const SAMPLES = 4096;
  /** A field left alone this long, in milliseconds, has its value committed. */
  const IDLE_MS = 1000;
  /** How often the value of a field being edited goes to the worker, when it is not a credential's, which goes at each input. */
  const LIVE_MS = 250;
  /** The longest value sent as live; a longer one could not be matched whole. The longest recorded. */
  const LIVE_CHARS = 8192;
  const VALUE_CHARS = 1000;
  /** The most fields whose live values wait for the port, and the most files a file event names. */
  const LIVE_HELD = 50;
  const FILES_MAX = 20;
  /** How long the files dropped on a file input wait for its change, which records them, in milliseconds. */
  const DROP_CHANGE_MS = 1000;
  /** A pointer drag: at least this far, in CSS pixels, and this long, in milliseconds. */
  const DRAG_PX = 10;
  const DRAG_MS = 150;
  /** How long after a pointer drag the click Chrome sends for it is not one. */
  const DRAG_CLICK_MS = 500;
  /** Outside a form, the fields a password manager fills are read from at most this many of the page's inputs, and at most FILLED_MAX of them. */
  const INPUTS_SCAN = 2000;
  const FILLED_MAX = 50;
  /** After a trigger, an outline waits for this long without a change to the document, and at most SETTLE_MS. */
  const QUIET_MS = 500;
  const SETTLE_MS = 3000;
  /** A frame's outlines are at least OUTLINE_MS apart, twice as long after one that reached a budget, up to OUTLINE_MAX_MS. */
  const OUTLINE_MS = 1000;
  const OUTLINE_MAX_MS = 30_000;
  /** How long an outline waits for the page to be idle. */
  const OUTLINE_IDLE_MS = 1000;
  /** How long after a commit a change elsewhere in the document is the page's answer to it. */
  const INPUT_MS = 1500;
  /** What makes an action's settle a change worth a snapshot: nodes of an outline that differ, elements added, or a toggle of an element holding as many. */
  const SNAP_NODES = 10;
  const SNAP_ELEMENTS = 20;
  /** Attributes that show or hide what an element holds. */
  const TOGGLES = new Set(['class', 'hidden', 'open', 'style', 'aria-hidden', 'aria-expanded']);
  /** Roles of what an outline showing it for the first time makes a snapshot worth taking. */
  const SURFACES = new Set(['dialog', 'alertdialog', 'menu', 'tabpanel', 'listbox']);
  /** How long Stop waits for the schemas of a frame's databases, within the worker's wait for every agent. */
  const FINAL_SCHEMAS_MS = 400;
  /** How long a load's snapshot waits for the page's fonts. */
  const FONTS_MS = 1000;
  /** The most frames snapInfo() looks through the document for, and elements it looks at. */
  const FRAMES_SCAN = 100_000;
  /** This agent's own name for the fields it reports, so that two documents of a frame never share one. */
  const INSTANCE = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  const NAMED_KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']);
  /** The keys that move within a field, which do not end its edit: any other key recorded does. */
  const MOVE_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']);
  const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn', 'FnLock', 'Hyper', 'Super', 'OS', 'Process', 'Dead', 'Unidentified']);
  const MAC = /Mac/i.test(root.navigator?.userAgentData?.platform ?? root.navigator?.platform ?? '');
  const isTop = (() => {
    try {
      return root.top === root;
    } catch {
      return false;
    }
  })();

  /** dormant: waiting to be armed. pending: a subframe recording its first interaction until it hears back. armed. disposed. */
  let state = 'dormant';
  /** What arming said: { boot, mask, ignore, frameIgnored }. */
  let config = null;
  let port = null;
  let portReady = false;
  let attempt = 0;
  let reconnectTimer = null;
  let said = false;
  /** Actions waiting for the port: { item, els }, as send() holds them. */
  let buffer = [];
  let bufferChars = 0;
  let overflow = null;
  let batch = [];
  let batchTimer = null;
  let pointer = null;
  /** The last click sent: { el, label, when }, for the click a <label> passes on to its field. */
  let lastClick = null;
  let scrolls = new WeakMap();
  /** The scrolls deferred within their second (see onScrollEnd()), as their scrollers' entries. */
  let deferred = new Set();
  /** The field being edited: { el, kind, boxes, started, timer, ignored }. See onInput(). */
  let edit = null;
  /**
   * What each field's edit last committed, so that the paths that end one
   * edit (its change, the focus leaving it, an action, its second alone)
   * commit it once. A new edit begins afresh: the same value typed again is
   * committed again, as a message sent twice is.
   */
  let committed = new WeakMap();
  /** Each field's id among the fields this agent reports, `${INSTANCE}:${n}`. */
  const fieldIds = new WeakMap();
  const boxIds = new WeakMap();
  let fieldCount = 0;
  /** Live values waiting to go, by field id, and when they go. */
  let liveQueue = new Map();
  let liveTimer = null;
  let liveDue = 0;
  /** The HTML5 drag under way, begun in this document: { at, x, y, el, from }. */
  let dragging = null;
  /** When the last pointer drag ended, whose click is not one. */
  let draggedAt = -Infinity;
  /** Files dropped on a file input, waiting for its change: { el, at, list, timer }. See onDrop(). */
  let droppedOn = null;
  /** The split boxes found for a field at its focus, for its inputs. */
  let boxesOf = new WeakMap();
  /** The actions sent, counted, for each to have a name of its own (`a`). */
  let actionCount = 0;
  /**
   * Outlines: the settle under way after a trigger ({ reason, of, observer,
   * quiet, deadline }), the one waiting for its time and the page to be
   * idle, when the last was taken and how long until the next may be, the
   * commit whose answer is watched for, one held for the port, and whether
   * this document's load has been outlined.
   */
  let settling = null;
  let wanted = null;
  let outlineTimer = null;
  /** The wait for the page to be idle: { id, idle }, `idle` when the id is requestIdleCallback's, not setTimeout's. */
  let idleHandle = null;
  let lastOutline = -Infinity;
  let outlineGap = OUTLINE_MS;
  let answering = null;
  let heldOutline = null;
  let loadOutlined = false;
  /** A page shown again from the back/forward cache: its load outline waits for the port's arm, which says whether the capture takes one. */
  let loadOnArm = false;
  /** The outline a pending subframe's first action asks for, taken once it is armed. */
  let deferredOutline = null;
  /**
   * Snapshots: the outline at the last one asked for, to tell an action's
   * change by; a request held for the port; and whether a person acted in
   * this frame, which a snapshot takes a frame in for.
   */
  let snapNodes = null;
  let heldSnap = null;
  let touched = false;
  /**
   * The Storage stream: what this frame's storage held at the last read the
   * worker was sent, by area, the timer of the next read, how long it waits,
   * the schema reads (page/storage.js's schemaReads()) and the timer of the
   * first.
   */
  let watching = null;
  const stats = {};

  function alive() {
    try {
      return Boolean(root.chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  /**
   * The time of an event on the wall clock the entries use: from the event's
   * own timestamp, which does not drift. Read once per event, so that what
   * one event records (a commit before a key, and the key) has one time:
   * Date.now() moves in whole milliseconds, performance.now() in fractions.
   */
  const times = new WeakMap();
  const timeOf = (event) => {
    let at = times.get(event);
    if (at === undefined) {
      at = Date.now() - (performance.now() - event.timeStamp);
      times.set(event, at);
    }
    return at;
  };

  /** This frame's place among its ancestors' frames, from the top: [i, j, ...]. */
  function framePath() {
    const path = [];
    try {
      for (let w = root; w !== w.parent && path.length < 16; w = w.parent) {
        const parent = w.parent;
        let index = -1;
        for (let i = 0; i < parent.frames.length; i++) {
          if (parent.frames[i] === w) {
            index = i;
            break;
          }
        }
        path.unshift(index);
      }
    } catch {
      // A frame whose parent went meanwhile.
    }
    return path;
  }

  /** The origin of this frame's parent, for a frame whose own origin is opaque, such as a data: frame. */
  const parentOrigin = () => {
    try {
      return root.location.ancestorOrigins?.[0] ?? undefined;
    } catch {
      return undefined;
    }
  };
  const hello = () => ({ t: 'hello', url: root.location.href, top: isTop, path: framePath(), parent: isTop ? undefined : parentOrigin(), prerendering: Boolean(root.document.prerendering) });

  // --- arming -----------------------------------------------------------------------

  function sayHello() {
    if (state === 'disposed') return;
    if (!alive()) return dispose();
    said = true;
    let reply;
    try {
      reply = root.chrome.runtime.sendMessage(hello());
    } catch {
      return dispose();
    }
    Promise.resolve(reply).then(
      (answer) => {
        if (answer?.arm === true) arm(answer);
        else if (state === 'pending') disarm();
      },
      () => {
        if (state === 'pending') disarm();
      },
    );
  }

  function arm(answer) {
    if (state === 'disposed') return;
    configure(answer);
    // A pending subframe listened for every action before it knew what it records.
    if (state === 'pending') unlisten();
    if (state === 'dormant' || state === 'pending') listen();
    state = 'armed';
    if (!config.actions) forgetActions();
    // The rules of each linked sheet, before a script can change them (page/snapshot.js).
    if (config.snapshots) noteSheets();
    // A top frame's outline and snapshot once its document has loaded, and taken in.
    if ((config.outlines || config.snapshots) && isTop && !loadOutlined) {
      loadOutlined = true;
      if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', () => outlineAfter('load'), { once: true });
      else outlineAfter('load');
    }
    // A subframe is outlined once a person has acted in it: after that first action.
    const deferred = deferredOutline;
    deferredOutline = null;
    if (deferred) outlineAfter(deferred.reason, deferred.of);
    // The password fields there are, before a show-password toggle can make them text.
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', () => describe.notePasswords(root.document), { once: true });
    else describe.notePasswords(root.document);
    // What a pending subframe recorded before it knew what to leave out,
    // and the pointerdown whose click is still to come.
    buffer = buffer.filter((held) => refilter(held) !== false);
    bufferChars = buffer.reduce((n, held) => n + JSON.stringify(held.item).length, 0);
    batch = batch.filter((held) => refilter(held) !== false);
    if (pointer) pointer.target = again(pointer.el, pointer.target);
    connect();
  }

  /** With Actions off: no action is held, nor the outline of one. */
  function forgetActions() {
    buffer = [];
    bufferChars = 0;
    batch = [];
    pointer = null;
    deferredOutline = null;
  }

  function configure(answer) {
    config = {
      boot: typeof answer.boot === 'string' ? answer.boot : null,
      mask: answer.policy?.maskCredentials !== false,
      // What it records: actions, outlines, or both.
      actions: answer.policy?.actions !== false,
      outlines: answer.policy?.outlines === true && outliner !== null,
      // Asked for by the top frame alone: a snapshot takes the frames in.
      snapshots: answer.policy?.snapshots === true && snapshotter !== null && isTop,
      // Web Storage and IndexedDB schemas, read here (page/storage.js);
      // the schemas only in the lowest armed frame of its origin in the tab.
      // Not in a frame inside an element never described, of which nothing is recorded.
      storage: answer.policy?.storage === true && storageReader !== null && answer.frameIgnored !== true,
      schemas: answer.schemas !== false,
      ignore: describe.ignoreSelectors(answer.ignore),
      // The worker found this frame inside an element never described, in a frame above it.
      frameIgnored: answer.frameIgnored === true,
    };
  }

  /** Back to dormant: no listeners, nothing held, no port. */
  function disarm() {
    if (state === 'disposed') return;
    unlisten();
    state = 'dormant';
    config = null;
    buffer = [];
    bufferChars = 0;
    overflow = null;
    batch = [];
    clearTimeout(batchTimer);
    batchTimer = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    pointer = null;
    for (const entry of deferred) clearTimeout(entry.timer);
    deferred = new Set();
    scrolls = new WeakMap();
    if (edit) clearTimeout(edit.timer);
    edit = null;
    clearTimeout(liveTimer);
    liveTimer = null;
    liveQueue = new Map();
    dragging = null;
    if (droppedOn) clearTimeout(droppedOn.timer);
    droppedOn = null;
    stopOutlines();
    // The next arming, as by the next capture, finds this document as a new
    // one: outlined at once, and at its first pace, not the one this arming
    // reached.
    loadOutlined = false;
    lastOutline = -Infinity;
    outlineGap = OUTLINE_MS;
    snapNodes = null;
    heldSnap = null;
    unwatchStorage();
    portReady = false;
    if (port) {
      const gone = port;
      port = null;
      try {
        gone.disconnect();
      } catch {
        // Already gone.
      }
    }
  }

  /** Taken apart for good, as by an extension reload: nothing of it is left in the frame. */
  function dispose() {
    if (state === 'disposed') return;
    disarm();
    state = 'disposed';
    removeTriggers();
    try {
      root.chrome?.runtime?.onMessage?.removeListener(onMessage);
    } catch {
      // An orphaned context.
    }
    if (root[NAMESPACE] === api) delete root[NAMESPACE];
  }

  /** The worker's messages: recheck, disarm and final. Only from this extension. */
  function onMessage(msg, sender) {
    if (!alive()) return dispose();
    if (sender?.id !== root.chrome.runtime.id || sender.tab) return;
    switch (msg?.t) {
      case 'recheck':
        if (state === 'dormant' && (isTop || said)) sayHello();
        else if (state === 'armed' && !port) reconnectNow();
        return;
      case 'disarm':
        disarm();
        return;
      case 'final':
        flushAll();
        finalOutline();
        return;
      case 'route':
        // The worker saw the top frame's document move to another view.
        if (isTop) outlineAfter('route');
        return;
      case 'outline':
        // Snapshot now.
        outlineAfter('manual');
        return;
      default:
    }
  }

  // A subframe says hello on its first trusted interaction, and records it.
  // A focus is one too, but not that a person acted in the frame: a script's
  // focus() and an autofocus are trusted events as well, as a chat widget's
  // input is focused with no one touching it. A pointer or a key is.
  const TRIGGERS = ['pointerdown', 'keydown', 'focusin'];
  function onTrigger(event) {
    if (!alive()) return dispose();
    if (!event.isTrusted || state !== 'dormant') return;
    if (event.type !== 'focusin') touched = true;
    removeTriggers();
    state = 'pending';
    listen();
    handlers[event.type]?.(event);
    sayHello();
  }
  function addTriggers() {
    for (const type of TRIGGERS) root.addEventListener(type, onTrigger, { capture: true, passive: true });
  }
  function removeTriggers() {
    for (const type of TRIGGERS) root.removeEventListener(type, onTrigger, { capture: true });
  }

  // --- what is recorded -----------------------------------------------------------------

  const maskUrl = () => (config === null || config.mask ? mask?.maskUrl ?? null : null);
  const describeOptions = () => ({ ignore: config?.ignore ?? [], maskUrl: maskUrl() });

  /**
   * Whether this whole frame is under the ignore list: its <iframe> in the
   * page, or in a frame above, matches it. The worker says so for frames
   * whose way up crosses an origin, which a frame cannot look past; a frame
   * looks up through the frames of its own origin itself, at every action,
   * since a page can move a frame meanwhile.
   */
  function inIgnoredFrame() {
    if (config?.frameIgnored) return true;
    if (!config?.ignore.length) return false;
    try {
      // frameElement is null where the parent is of another origin.
      for (let w = root, depth = 0; w !== w.parent && depth < 16; w = w.parent, depth++) {
        const owner = w.frameElement;
        if (!owner) return false;
        if (describe.ignoredBy(owner, config.ignore)) return true;
      }
    } catch {
      return true;
    }
    return false;
  }

  /**
   * The descriptor of an element an action names, or only that it is
   * ignored, in a frame under the ignore list. With Mask credentials on, an
   * option of a custom listbox whose choices are credentials is described
   * by its role and box only: it is named by its text, which is the choice.
   */
  function describeEl(el) {
    if (inIgnoredFrame()) return { ignored: true };
    const d = describe.describe(el, describeOptions());
    return d.role === 'option' && masks() && maskedOption(describe.actOn(el) ?? el) ? bare(d) : d;
  }

  /** Whether `option`'s chooser (see optionAt()) is one whose choices are credentials. */
  function maskedOption(option) {
    const chooser = describe.chooserOf(option) ?? option.parentElement;
    return Boolean(chooser && describe.choiceReason(chooser));
  }

  /** A descriptor with nothing of what its element says: its role, element, states, box and shadow root. */
  function bare(d) {
    if (d.ignored) return d;
    const out = {};
    for (const key of ['role', 'tag', 'state', 'rect', 'shadow']) if (d[key] !== undefined) out[key] = d[key];
    return out;
  }

  function onPointerDown(event) {
    // Trusted: measured() lets no other through.
    touched = true;
    if (event.isPrimary === false) return;
    const point = [event.clientX, event.clientY];
    const el = describe.targetOf(event, { point });
    watchRoots(el);
    // A click on a form's show-password toggle: its password fields first.
    describe.notePasswords(el?.closest?.('form') ?? el);
    beforeAction(el, timeOf(event));
    pointer = { at: timeOf(event), x: event.clientX, y: event.clientY, button: event.button, target: describeEl(el), el, when: performance.now(), choice: event.button === 0 ? optionAt(el) : null };
  }

  /** click, auxclick, dblclick and contextmenu: one click event each, the target as pointerdown found it. */
  function onClick(event) {
    // The second click of a double click, with count 2, says it; a right
    // click's contextmenu says what its auxclick would.
    if (event.type === 'dblclick' || (event.type === 'auxclick' && event.button === 2)) return;
    const menu = event.type === 'contextmenu';
    // The click Chrome sends after a pointer drag, to what both ends are in: the drag says it.
    if (!menu && event.detail > 0 && performance.now() - draggedAt < DRAG_CLICK_MS) {
      draggedAt = -Infinity;
      return;
    }
    const p = pointer && performance.now() - pointer.when < POINTER_MS && pointer.button === event.button && (menu || event.detail > 0) ? pointer : null;
    if (p) pointer = null;
    let target = p?.target;
    let el = p?.el;
    if (!target) {
      el = describe.targetOf(event, { point: event.detail > 0 ? [event.clientX, event.clientY] : null });
      // A click on a <label> is passed on to its field as a click of its
      // own, with no pointerdown: the person made one click, recorded once.
      const now = performance.now();
      if (lastClick?.label && lastClick.el !== el && now - lastClick.when < 100 && lastClick.label.control === el) {
        lastClick = null;
        return;
      }
      target = describeEl(el);
    }
    lastClick = { el, label: el?.closest?.('label') ?? null, when: performance.now() };
    const fromPointer = Boolean(p) || event.detail > 0;
    // A password manager may have filled in the form's credentials.
    if (!menu) readFilled(el);
    const item = {
      kind: 'click',
      at: p?.at ?? timeOf(event),
      button: event.button,
      count: menu ? undefined : event.detail,
      x: fromPointer ? (p?.x ?? event.clientX) : undefined,
      y: fromPointer ? (p?.y ?? event.clientY) : undefined,
      target,
    };
    send(item, [el]);
    if (!menu && event.button === 0) {
      choose(p ? p.choice : optionAt(el), p?.at ?? timeOf(event));
      outlineAfter('action', item.a);
    }
  }

  function onSubmit(event) {
    const form = event.composedPath?.()[0] ?? event.target;
    if (!form || form.localName !== 'form') return;
    const submitter = event.submitter ?? null;
    beforeAction(form, timeOf(event));
    readFilled(form);
    const attr = (el, name) => (el ? Element.prototype.getAttribute.call(el, name) : null);
    let method = String(attr(submitter, 'formmethod') || attr(form, 'method') || 'get').toUpperCase();
    if (!['GET', 'POST', 'DIALOG'].includes(method)) method = 'GET';
    let action;
    if (method !== 'DIALOG') {
      try {
        const href = describe.formAction(form, submitter);
        const masked = new URL(maskUrl()?.(href) ?? href);
        action = `${masked.pathname}${masked.search}`.slice(0, 200);
      } catch {
        action = undefined;
      }
    }
    // The method a form asks the server for: a hidden _method field, as
    // frameworks write it. Never a field a person types into.
    let override;
    try {
      const field = Element.prototype.querySelector.call(form, 'input[type=hidden][name="_method"]');
      const value = String(field?.value ?? '').toUpperCase();
      if (/^[A-Z]{1,16}$/.test(value) && value !== method) override = value;
    } catch {
      override = undefined;
    }
    const item = {
      kind: 'submit',
      at: timeOf(event),
      method,
      action,
      override,
      target: describeEl(form),
      submitter: submitter ? describeEl(submitter) : undefined,
    };
    send(item, [form, submitter]);
    outlineAfter('action', item.a);
  }

  function onKeyDown(event) {
    touched = true;
    if (event.isComposing || event.repeat || MODIFIER_KEYS.has(event.key)) return;
    if (event.getModifierState?.('AltGraph')) return;
    const named = NAMED_KEYS.has(event.key) || /^F(?:[1-9]|1[0-2])$/.test(event.key);
    const chord = event.ctrlKey || event.metaKey;
    if (!named && !chord) return;
    // Option on a Mac types characters.
    if (MAC && event.altKey && !event.ctrlKey && !event.metaKey) return;
    const el = describe.targetOf(event);
    watchRoots(el);
    describe.notePasswords(el);
    const field = event.key === 'Enter' || event.key === 'Tab' ? null : fieldFrom(el);
    if (field && reasonOf(field, () => valueOf(field))) return;
    const enter = event.key === 'Enter' && !chord;
    // The field being edited is committed before the key, unless the key moves within it.
    beforeAction(el, timeOf(event), { ends: !MOVE_KEYS.has(event.key) });
    if (enter) readFilled(el);
    const mods = [];
    if (event.ctrlKey) mods.push('ctrl');
    if (event.altKey) mods.push('alt');
    if (event.shiftKey) mods.push('shift');
    if (event.metaKey) mods.push('meta');
    const item = { kind: 'key', at: timeOf(event), key: event.key, mods, target: describeEl(el) };
    send(item, [el]);
    // Enter on a combobox or listbox chooses the option it points at.
    if (enter) {
      choose(optionAt(activeOption(el)), timeOf(event));
      outlineAfter('action', item.a);
    }
  }

  /** A scroller's position: the page's for the document, the element's own otherwise. */
  function positionOf(scroller) {
    const doc = root.document;
    if (scroller === doc || scroller === doc.documentElement || scroller === doc.scrollingElement || scroller === doc.body) {
      const page = doc.scrollingElement ?? doc.documentElement;
      return { x: root.scrollX, y: root.scrollY, maxY: Math.max(0, page.scrollHeight - root.innerHeight), target: inIgnoredFrame() ? { ignored: true } : { role: 'document' }, el: doc };
    }
    return {
      x: scroller.scrollLeft,
      y: scroller.scrollTop,
      maxY: Math.max(0, scroller.scrollHeight - scroller.clientHeight),
      target: describeEl(scroller),
      el: scroller,
    };
  }

  /** scrollend: where a scroller came to rest, at most once a second each, the latest position. */
  function onScrollEnd(event) {
    let scroller = event.composedPath?.()[0] ?? event.target;
    if (!scroller || (scroller.nodeType !== 1 && scroller.nodeType !== 9)) return;
    if (scroller.nodeType === 1 && (scroller === root.document.documentElement || scroller === root.document.body)) scroller = root.document;
    const now = performance.now();
    const at = timeOf(event);
    const entry = scrolls.get(scroller);
    const emit = (when, url) => {
      const { target, el, ...where } = positionOf(scroller);
      send({ kind: 'scroll', at: when, url, ...where, target }, [el], { batched: true });
    };
    if (!entry || now - entry.last >= SCROLL_MS) {
      scrolls.set(scroller, { last: now, timer: null, at: null, emit: null });
      emit(at);
      return;
    }
    // Within its second: the latest position, once the second is up, or
    // sooner, before the next action or when the page goes away.
    entry.at = at;
    entry.url = root.location.href;
    entry.emit = emit;
    if (!entry.timer) {
      entry.timer = setTimeout(() => sendDeferred(entry), SCROLL_MS - (now - entry.last));
      deferred.add(entry);
    }
  }

  /** A scroller's deferred position, sent now: at the time of its latest scrollend, from where it is. */
  function sendDeferred(entry) {
    clearTimeout(entry.timer);
    entry.timer = null;
    deferred.delete(entry);
    entry.last = performance.now();
    if (state === 'armed' || state === 'pending') entry.emit(entry.at, entry.url);
  }

  /** The edit under way committed, every deferred scroll into the batch, and the batch and the live values to the worker: what the agent holds, sent. */
  function flushAll() {
    commitEdit(Date.now());
    flushDrop();
    for (const entry of [...deferred]) sendDeferred(entry);
    flushBatch();
    flushLive();
  }

  /** The page goes away, or out of sight, where a timer may never fire again: what is held goes now. */
  function onHidden(event) {
    if (event.type === 'visibilitychange' && root.document.visibilityState !== 'hidden') return;
    flushAll();
    // What the page wrote to its storage before it went, while the port may still deliver it.
    if (watching) readStorage();
    // A document going away is outlined no more: the next one takes its load.
    if (event.type === 'pagehide') stopOutlines();
  }

  function onPageShow(event) {
    if (!event.persisted || state !== 'armed') return;
    // Back from the back/forward cache. Chrome closed the page's port to the
    // worker as it went in, and does not tell the page so before it is shown
    // again, if then: a port the agent still holds is dead, and what it sent
    // on it lost. Another is opened at once, and what is sent meanwhile
    // waits for it.
    if (port) {
      const gone = port;
      port = null;
      portReady = false;
      try {
        gone.disconnect();
      } catch {
        // Gone already.
      }
    }
    // Shown again, as a load is: outlined as it is now, once the port's arm
    // says how, as the capture recording now may not be the one it was
    // armed by (see onPortMessage()).
    loadOnArm = isTop;
    reconnectNow();
  }

  function onFocusIn(event) {
    const el = describe.targetOf(event);
    watchRoots(el);
    noteField(el);
  }

  /** A field taking the focus: the password fields there, the split boxes it is one of, and what it is called, found once per focus. */
  function noteField(el) {
    describe.notePasswords(el);
    const field = describe.fieldOf(el);
    if (field?.kind === 'text') {
      const boxes = describe.compositeOf(field.el);
      boxesOf.set(field.el, boxes);
      namedReasons.delete(boxes ? boxes[0] : field.el);
    } else if (field) {
      namedReasons.delete(field.el);
    }
  }

  /** A wheel turned over a scroller: its shadow roots listened on before its first scrollend, with nothing clicked in them first. */
  function onWheel(event) {
    watchRoots(describe.targetOf(event, { point: [event.clientX, event.clientY] }));
  }

  // --- Outlines without Actions ------------------------------------------------------------
  //
  // The agent records no action then, but what is typed into a credential
  // field still masks the outlines, and the requests, that hold it: at each
  // focus the password fields there are noted, before a show-password
  // toggle can make one text, and at each input a credential's value goes
  // to the worker as a live value, in memory only. Nothing else of a field
  // is read or sent, and no shadow root is listened on.

  function onCredentialFocus(event) {
    noteField(describe.targetOf(event));
  }

  function onCredentialInput(event) {
    if (!masks()) return;
    const field = fieldFrom(describe.targetOf(event));
    if (field?.kind === 'text' && isCredential(field)) live(field);
  }

  // --- fields ------------------------------------------------------------------------------
  //
  // A text field or an editable region is edited from its first input to
  // its commit; a choice (a select, a checkbox, a radio, a slider, a date)
  // commits at each change. Split boxes, as of a one-time code, are one
  // field, the first box's, whose value is theirs joined: the focus moving
  // from box to box commits nothing.

  /** The field at `node`, split boxes taken as one: { el, kind, boxes }, or null. */
  function fieldFrom(node) {
    const field = describe.fieldOf(node);
    if (!field || field.kind !== 'text') return field;
    let boxes = boxesOf.get(field.el);
    if (boxes === undefined) {
      boxes = describe.compositeOf(field.el);
      boxesOf.set(field.el, boxes);
    }
    return boxes ? { el: boxes[0], kind: 'text', boxes } : field;
  }

  const idIn = (ids, el) => {
    let id = ids.get(el);
    if (!id) {
      id = `${INSTANCE}:${++fieldCount}`;
      ids.set(el, id);
    }
    return id;
  };
  /** A field's id, and a box's own, for the group it holds. */
  const fieldId = (el) => idIn(fieldIds, el);
  const boxId = (el) => idIn(boxIds, el);

  /** Elements that begin a line, whose text an editable region's reading puts on a line of its own. */
  const BLOCK = /^(?:address|article|aside|blockquote|dd|details|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)$/;

  /**
   * The text of an editable region, read without layout: its text, a line
   * break for each <br> and between blocks, at most LIVE_CHARS and a bit.
   * What is in an element never described is left out.
   */
  function editableText(host) {
    let out = '';
    let nodes = 0;
    const ignore = config?.ignore ?? [];
    // FILTER_REJECT (2) leaves out an element and all it holds.
    const filter = ignore.length ? { acceptNode: (node) => (node.nodeType === 1 && describe.matchesAny(node, ignore) ? 2 : 1) } : null;
    const walker = root.document.createTreeWalker(host, 5 /* SHOW_ELEMENT | SHOW_TEXT */, filter);
    for (let node = walker.nextNode(); node && out.length <= LIVE_CHARS && nodes < 20_000; node = walker.nextNode(), nodes++) {
      if (node.nodeType === 3) out += node.data.slice(0, LIVE_CHARS + 1 - out.length);
      else if (node.localName === 'br' || (BLOCK.test(node.localName) && out && !out.endsWith('\n'))) out += '\n';
    }
    return out.trim();
  }

  /** What a field holds: its value, the boxes' joined, a region's text. */
  function valueOf(field) {
    if (field.boxes) return field.boxes.map((box) => String(box.value ?? '')).join('');
    if (field.kind === 'editable') return editableText(field.el);
    return String(field.el.value ?? '');
  }

  /** What each field is called makes it a credential or not, found once per focus: what it holds cannot change that. */
  const namedReasons = new WeakMap();

  /** Why a field is a credential by what it is and is called, or null. */
  function namedReason(field) {
    let named = namedReasons.get(field.el);
    if (named === undefined) {
      named = field.boxes ? describe.compositeReason(field.boxes, '') : describe.fieldReason(field.el);
      namedReasons.set(field.el, named);
    }
    return named;
  }

  /**
   * Why what a field holds is a credential, or null: by what it is called,
   * else by `value`, what it holds, which may be given as a function, read
   * only when the name says nothing.
   */
  function reasonOf(field, value) {
    const named = namedReason(field);
    if (named) return named;
    const v = typeof value === 'function' ? value() : value;
    return field.boxes ? describe.compositeReason(field.boxes, v) : describe.valueReason(field.el, v);
  }

  const masks = () => config?.mask !== false;

  /** Fields found to hold a credential by their value, for how often their live values go. */
  const valueReasons = new WeakMap();

  /**
   * Hand a field's value to the worker: live, or with `commit` as just
   * committed. What it holds is read when it goes, so that a large region
   * is not read at each keystroke.
   */
  function live(field, { commit = false } = {}) {
    const f = fieldId(field.el);
    const waiting = liveQueue.get(f);
    const credential = isCredential(field);
    // Every state a credential field holds masks what the page stores (see maskStored()).
    if (credential && config?.storage && masks()) noteTyped(field);
    queueLive(f, { field, commit: commit || Boolean(waiting?.commit), at: Date.now() }, credential);
  }

  /**
   * Whether a field's value is a credential's, and so goes to the worker at
   * once: by what the field is called, or a value it held before, or, for a
   * text field or split boxes, by what it holds now, as the last digit of a
   * card number typed into boxes that say nothing makes it one. The page's
   * own listeners, which run next, may send it there and then, and a dialog
   * they open keeps the page's thread, the agent's too, from sending it
   * later. An editable region's text is read only when it goes: a long one
   * read at each input would cost the page.
   */
  function isCredential(field) {
    if (namedReason(field) || valueReasons.has(field.el)) return true;
    if (field.kind === 'editable') return false;
    const value = valueOf(field);
    return value.length <= LIVE_CHARS && describe.valueReason(field.boxes?.[0] ?? field.el, value) !== null;
  }

  /**
   * Queue what goes to the worker for field `f`, the latest only, and say
   * when it goes: a credential's at once, since the page's own listeners,
   * which run after the agent's, may send it there and then, as a one-time
   * code that submits itself on its last digit does; another's within
   * LIVE_MS. A credential's values are short.
   */
  function queueLive(f, entry, credential) {
    if (liveQueue.size >= LIVE_HELD && !liveQueue.has(f)) liveQueue.delete(liveQueue.keys().next().value);
    liveQueue.delete(f);
    liveQueue.set(f, entry);
    if (credential) return flushLive();
    const now = performance.now();
    if (liveTimer && liveDue <= now + LIVE_MS) return;
    clearTimeout(liveTimer);
    liveDue = now + LIVE_MS;
    liveTimer = setTimeout(flushLive, LIVE_MS);
  }

  /** What a queued entry sends: { f, v, r, c, at } for its field, and each group of a card number's boxes too. */
  function liveItems(f, entry) {
    if (entry.item) return [entry.item];
    const { field, commit, at } = entry;
    const value = valueOf(field);
    if (value.length > LIVE_CHARS) return [];
    const reason = reasonOf(field, value);
    if (reason) valueReasons.set(field.el, reason);
    const flags = { ...(reason ? { r: reason } : {}), ...(commit ? { c: true } : {}), at };
    const items = [{ f, v: value, ...flags }];
    // A page may send each group of a card number's boxes on its own.
    if (field.boxes && reason) {
      for (const box of field.boxes) {
        const v = String(box.value ?? '');
        if (v.length >= 4) items.push({ f: boxId(box), v, ...flags });
      }
    }
    return items;
  }

  /**
   * The live values waiting, to the worker. Kept, the latest of each field,
   * while there is no port. With `credentials`, as for a sync, only those
   * that are a credential's (see isCredential()), and a paste's: the others,
   * which mask nothing, keep their time, and an editable region is not read
   * for it.
   */
  function flushLive({ credentials = false } = {}) {
    if (!credentials) {
      clearTimeout(liveTimer);
      liveTimer = null;
    }
    if (!liveQueue.size || !port || !portReady) return;
    const items = [];
    for (const [f, entry] of liveQueue) {
      if (credentials && !entry.item && !isCredential(entry.field)) continue;
      items.push(...liveItems(f, entry));
      liveQueue.delete(f);
    }
    if (!items.length) return;
    try {
      port.postMessage({ t: 'live', items });
    } catch {
      // Gone: they are memory-only in any case.
    }
  }

  /** A value clipped to what an input event records of it, VALUE_CHARS, never inside a surrogate pair. */
  const clipped = (value) => (value.length > VALUE_CHARS ? value.slice(0, VALUE_CHARS).replace(/[\ud800-\udbff]$/, '') : value);

  /** A value as an input event carries it: { masked } with Mask credentials on for a credential, else clipped. */
  function shownValue(value, reason, item) {
    if (reason && masks()) {
      item.value = { masked: reason };
      return;
    }
    item.value = clipped(value);
    if (value.length > VALUE_CHARS) item.truncated = true;
  }

  /** The names of a select's chosen options. */
  function chosenNames(select) {
    const out = [];
    try {
      for (const option of select.selectedOptions) {
        if (out.length >= 10) break;
        out.push(String(option.label ?? option.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80));
      }
    } catch {
      // A select the page took apart meanwhile.
    }
    return out;
  }

  /**
   * Commit a field's value: an input event, and the value, live, to the
   * worker first. Nothing when its edit has committed it already, and only
   * the live value for an edit made inside an element never described. A
   * choice (`choice`) commits at each change, which only a change fires: a
   * radio chosen again after another of its group is a choice again.
   */
  function commitField(field, at, via, { choice = false } = {}) {
    const el = field.el;
    const value = valueOf(field);
    // What is recorded of a long value is its start, which is classified too:
    // a card number written in groups there is one, however long the rest.
    // A value that could be a card number still being typed, as when a
    // person stops before its last digit, is masked as one.
    const reason =
      reasonOf(field, value) ?? (value.length > VALUE_CHARS ? reasonOf(field, clipped(value)) : null) ?? (describe.cardStartIn(el, value) ? 'card' : null);
    const check = el.localName === 'input' && (el.type === 'checkbox' || el.type === 'radio');
    if (!choice) {
      if (committed.get(el) === value) return;
      committed.set(el, value);
    }
    const item = { kind: 'input', at, state: 'commit', f: fieldId(el), target: describeEl(el) };
    // A field never described is not recorded; its value may still mask what sends it.
    if (item.target.ignored || field.ignored) {
      live(field, { commit: true });
      return flushLive();
    }
    if (via) item.via = via;
    shownValue(value, reason, item);
    if (check) item.checked = el.checked;
    if (el.localName === 'select' && !(reason && masks())) item.selected = chosenNames(el);
    if (field.boxes) item.boxes = field.boxes.length;
    live(field, { commit: true });
    flushLive();
    send(item, [el]);
    watchAnswer(field, item.a);
  }

  /** Commit the field being edited, as it is. */
  function commitEdit(at) {
    const current = edit;
    if (!current) return;
    clearTimeout(current.timer);
    edit = null;
    if (!current.el.isConnected && !current.boxes) return;
    commitField(current, at, current.kind === 'editable' ? 'editable' : undefined);
  }

  /** Whether `el` is in the field being edited: the field itself, one of its boxes, or inside its region. */
  function inEdit(el) {
    if (!edit || !el) return false;
    if (edit.boxes) return edit.boxes.includes(el);
    return el === edit.el || (edit.kind === 'editable' && Node.prototype.contains.call(edit.el, el));
  }

  /**
   * Before an action of another kind: the field being edited committed
   * first, unless the action is in that field and does not end its edit
   * (`ends`, a key that does not move within it), the files of a drop still
   * waiting for their input's change recorded, and the live values sent.
   */
  function beforeAction(el, at, { ends = false } = {}) {
    if (edit && (ends || !inEdit(el))) commitEdit(at);
    flushDrop();
    flushLive();
  }

  function onInput(event) {
    const field = fieldFrom(describe.targetOf(event));
    if (!field || field.kind === 'file') return;
    const at = timeOf(event);
    if (field.kind === 'choice') {
      // A slider or a colour as it moves: live; its change commits it.
      live(field);
      return;
    }
    if (edit && edit.el !== field.el) commitEdit(at);
    // Typed inside an element never described in an editable region: the edit is never described either.
    const inIgnored = field.kind === 'editable' && typedInIgnored(field.el);
    if (!edit) {
      edit = { ...field, started: at, timer: null, ignored: inIgnored };
      committed.delete(field.el);
      const target = describeEl(field.el);
      if (!target.ignored && !inIgnored) send({ kind: 'input', at, state: 'start', f: fieldId(field.el), via: field.kind === 'editable' ? 'editable' : undefined, target }, [field.el], { batched: true });
    } else if (inIgnored) {
      edit.ignored = true;
    }
    clearTimeout(edit.timer);
    edit.timer = setTimeout(() => commitEdit(Date.now()), IDLE_MS);
    live(field);
  }

  /** Whether the caret of the editable region `host` is in an element never described inside it, where what is typed went. */
  function typedInIgnored(host) {
    const ignore = config?.ignore ?? [];
    if (!ignore.length) return false;
    try {
      const at = root.getSelection?.()?.focusNode;
      const el = at && (at.nodeType === 1 ? at : at.parentElement);
      if (!el || el === host || !Node.prototype.contains.call(host, el)) return false;
      for (let node = el; node && node !== host; node = node.parentElement) if (describe.matchesAny(node, ignore)) return true;
    } catch {
      return true;
    }
    return false;
  }

  function onChange(event) {
    const target = describe.targetOf(event);
    const field = fieldFrom(target);
    if (!field || field.kind === 'editable') return;
    if (field.kind === 'file') {
      // The files a drop on it gave it, or those picked.
      const dropped = droppedOn?.el === field.el ? droppedOn : null;
      if (dropped) {
        clearTimeout(dropped.timer);
        droppedOn = null;
      }
      return onFiles(dropped ? dropped.at : timeOf(event), field.el, dropped ? 'drop' : 'picker', field.el.files);
    }
    if (field.kind === 'choice') {
      beforeAction(field.el, timeOf(event));
      return commitField(field, timeOf(event), undefined, { choice: true });
    }
    // A box of split boxes changes as the focus moves on to the next: the run commits when the focus leaves it.
    if (field.boxes) return;
    if (edit && edit.el === field.el) return commitEdit(timeOf(event));
    commitField(field, timeOf(event));
  }

  function onFocusOut(event) {
    if (!edit) return;
    const el = describe.targetOf(event);
    if (!inEdit(el)) return;
    // The focus moving between the boxes, or within the region.
    const next = event.relatedTarget;
    if (next && inEdit(next)) return;
    commitEdit(timeOf(event));
  }

  /**
   * The credentials a password manager may have filled in, with events of
   * its own that are never actions, read as live values before the action
   * that sends them: those of the form of `el`, split boxes included, or
   * outside a form, the page's fields that a password manager fills.
   */
  function readFilled(el) {
    if (!masks() || !el) return;
    let controls;
    try {
      const form = describe.formOf(el);
      if (form) controls = describe.controlsOf(form);
      else if (['button', 'link', 'menuitem'].includes(describe.roleOf(describe.actOn(el)))) controls = fillable();
      else return;
    } catch {
      return;
    }
    const seen = new Set();
    for (const control of controls) {
      const field = fieldFrom(control);
      if (!field || field.kind !== 'text' || seen.has(field.el)) continue;
      seen.add(field.el);
      const value = valueOf(field);
      if (value && reasonOf(field, value)) live(field);
    }
    flushLive();
  }

  /**
   * Text pasted into a field, or dropped on it: with Mask credentials on,
   * into a credential field, split boxes included, what it brings goes to
   * the worker as live values at once, as it is and without its spaces and
   * dashes, before the page's own listeners run. A page may take a paste
   * itself, spread it over split boxes by script, with no input event a
   * person made, and send the code from that very listener. Once those
   * listeners have run, the field, its boxes and its form's credential
   * fields are read again (see readFilled()).
   */
  function onTransfer(el, text) {
    if (!masks() || !el) return;
    const field = fieldFrom(el);
    if (!field || field.kind !== 'text') return;
    const brought = typeof text === 'string' && text.length <= LIVE_CHARS ? text : '';
    const reason = reasonOf(field, () => brought);
    if (!reason) return;
    const at = Date.now();
    for (const v of new Set([brought, brought.replace(/[\s-]+/g, '')])) {
      if (!v) continue;
      // Each a field of its own, so that neither replaces the other's latest value.
      const f = `${INSTANCE}:${++fieldCount}`;
      queueLive(f, { item: { f, v, r: reason, at } }, false);
    }
    flushLive();
    setTimeout(() => {
      if (state !== 'armed' && state !== 'pending') return;
      try {
        const again = fieldFrom(el);
        const value = again ? valueOf(again) : '';
        if (value && reasonOf(again, value)) live(again);
        readFilled(el);
      } catch {
        // A field the page took apart meanwhile.
      }
      flushLive();
    }, 0);
  }

  function onPaste(event) {
    let text = '';
    try {
      text = event.clipboardData?.getData('text/plain') ?? '';
    } catch {
      text = '';
    }
    onTransfer(describe.targetOf(event), text);
  }

  /** The page's inputs, a list Chrome keeps up to date, read through rather than searched: a search of the whole page at each click costs more. */
  let pageInputs = null;

  /** The fields of the page a password manager fills: passwords, and those whose autocomplete says one-time code or card. */
  function fillable() {
    pageInputs ??= root.document.getElementsByTagName('input');
    const out = [];
    for (let i = 0; i < pageInputs.length && i < INPUTS_SCAN && out.length < FILLED_MAX; i++) {
      const input = pageInputs[i];
      const type = input.type;
      if (type === 'password') out.push(input);
      else if (type !== 'checkbox' && type !== 'radio' && type !== 'hidden' && /one-time-code|cc-/i.test(input.getAttribute('autocomplete') ?? '')) out.push(input);
    }
    return out;
  }

  // --- choices of custom listboxes ------------------------------------------------------------

  /** The option an element with aria-activedescendant points at, in its tree. */
  function activeOption(el) {
    const id = el?.getAttribute?.('aria-activedescendant');
    if (!id) return null;
    const option = Node.prototype.getRootNode.call(el).getElementById?.(id) ?? root.document.getElementById(id);
    return option && describe.roleOf(option) === 'option' ? option : null;
  }

  /**
   * The option of a custom listbox at `el`, as a click or Enter would choose
   * it: { option, chooser, name, value, target, described }, the chooser
   * being the combobox that controls its listbox, or the listbox. Found
   * when the pointer goes down, before a page takes its list away. A native
   * select's option is its change's.
   */
  function optionAt(el) {
    const option = el ? describe.actOn(el) : null;
    if (!option || option.localName === 'option' || describe.roleOf(option) !== 'option') return null;
    const chooser = describe.chooserOf(option) ?? option.parentElement;
    if (!chooser) return null;
    // Its name without the text of what is never described, as its descriptor's.
    const [name = ''] = describe.nameOf(option, 'option', config?.ignore ?? []);
    const value = option.getAttribute('data-value') ?? option.getAttribute('value') ?? undefined;
    return { option, chooser, name, value, target: describeEl(chooser), described: describeEl(option) };
  }

  /**
   * A choice of an option of a custom listbox: an input of its chooser, via
   * option, with the option's name and value. With Mask credentials on, one
   * whose choices are credentials names its option by its role only (see
   * describeEl()).
   */
  function choose(choice, at) {
    if (!choice) return;
    const { option, chooser, name, value } = choice;
    // Neither the chooser nor the option may be one never described, as a listbox put inside one.
    if (choice.target.ignored || choice.described.ignored) return;
    const reason = describe.choiceReason(chooser);
    const item = { kind: 'input', at, state: 'commit', f: fieldId(chooser), via: 'option', target: choice.target, option: choice.described };
    shownValue(name, reason, item);
    if (!(reason && masks()) && value) item.optionValue = value.slice(0, VALUE_CHARS);
    if (reason) {
      // The option's value goes live under an id of its own, which the commit names for value links.
      if (value) item.fv = fieldId(option);
      const now = Date.now();
      queueLive(fieldId(chooser), { item: { f: fieldId(chooser), v: name, r: reason, c: true, at: now } }, true);
      if (value) queueLive(fieldId(option), { item: { f: fieldId(option), v: value, r: reason, c: true, at: now } }, true);
      flushLive();
    }
    send(item, [chooser, option]);
    watchAnswer({ el: chooser }, item.a);
  }

  // --- files and drags --------------------------------------------------------------------

  /** Files picked or dropped at `at`: their names, sizes and types, never a path and nothing of what they hold. */
  function onFiles(at, el, via, list) {
    const files = [];
    try {
      for (const file of list ?? []) {
        if (files.length >= FILES_MAX) break;
        files.push({ name: String(file.name ?? ''), size: file.size, type: String(file.type ?? '') });
      }
    } catch {
      return;
    }
    if (!files.length) return;
    beforeAction(el, at);
    const target = describeEl(el);
    if (!target.ignored) send({ kind: 'file', at, via, files, target }, [el]);
  }

  /**
   * Files dropped on a file input: the input takes them, and its change
   * follows, which records them once, as dropped. A page that takes them
   * itself, and stops the input from getting them, gives no change: they
   * are recorded DROP_CHANGE_MS later, or before what the agent sends next.
   */
  function holdDrop(el, at, list) {
    flushDrop();
    let files = [];
    try {
      files = [...list].slice(0, FILES_MAX);
    } catch {
      return;
    }
    droppedOn = { el, at, list: files, timer: setTimeout(flushDrop, DROP_CHANGE_MS) };
  }

  /** The files a drop gave a file input, recorded now, when no change came for them. */
  function flushDrop() {
    const held = droppedOn;
    if (!held) return;
    clearTimeout(held.timer);
    droppedOn = null;
    onFiles(held.at, held.el, 'drop', held.list);
  }

  function onDragStart(event) {
    const el = describe.targetOf(event, { point: [event.clientX, event.clientY] });
    beforeAction(el, timeOf(event));
    // A drag ends the pointer's press: no click, and no pointer drag.
    pointer = null;
    dragging = { at: timeOf(event), x: event.clientX, y: event.clientY, el, from: describeEl(el) };
  }

  function onDrop(event) {
    const el = describe.targetOf(event, { point: [event.clientX, event.clientY] });
    let files = null;
    try {
      files = event.dataTransfer?.files;
    } catch {
      files = null;
    }
    if (files?.length && !dragging) {
      const on = describe.actOn(el) ?? el;
      const field = describe.fieldOf(on);
      if (field?.kind === 'file') return holdDrop(field.el, timeOf(event), files);
      return onFiles(timeOf(event), on, 'drop', files);
    }
    // Text dropped on a field, as a paste.
    if (!files?.length) {
      let text = '';
      try {
        text = event.dataTransfer?.getData('text/plain') ?? '';
      } catch {
        text = '';
      }
      onTransfer(el, text);
    }
    const begun = dragging;
    dragging = null;
    if (!begun) return;
    send({ kind: 'drag', at: begun.at, via: 'html', dx: event.clientX - begun.x, dy: event.clientY - begun.y, from: begun.from, to: describeEl(el) }, [begun.el, el]);
  }

  function onDragEnd() {
    dragging = null;
  }

  /**
   * A pointer drag: pointerdown and pointerup on different elements, at
   * least DRAG_PX apart and DRAG_MS long, which is not a text selection.
   * The click Chrome sends after it is not recorded. A press that began on
   * a field is none: it moves a slider's thumb, or selects the text of a
   * text field, which getSelection() does not see, and Chrome gives the
   * pointerup to the field it began on, so the element under the pointer
   * is no drop.
   */
  function onPointerUp(event) {
    const p = pointer;
    if (event.isPrimary === false || !p || p.button !== event.button || dragging) return;
    if (describe.fieldOf(p.el)) return;
    const dx = event.clientX - p.x;
    const dy = event.clientY - p.y;
    if (performance.now() - p.when < DRAG_MS || Math.hypot(dx, dy) < DRAG_PX) return;
    let el = describe.targetOf(event, { point: [event.clientX, event.clientY] });
    // A page that captured the pointer gets its pointerup: what is under it is where it went.
    if (el === p.el) {
      try {
        el = root.document.elementFromPoint(event.clientX, event.clientY) ?? el;
      } catch {
        // As it was.
      }
    }
    if (!el || describe.actOn(el) === describe.actOn(p.el)) return;
    try {
      if (root.getSelection?.()?.isCollapsed === false) return;
    } catch {
      // No selection to read.
    }
    pointer = null;
    draggedAt = performance.now();
    send({ kind: 'drag', at: p.at, via: 'pointer', dx, dy, from: p.target, to: describeEl(el) }, [p.el, el]);
  }

  // --- shadow roots ------------------------------------------------------------------------
  //
  // submit, scrollend and change are not composed: fired in a shadow root,
  // their path ends at the root, and the window never sees them. So the
  // roots a person reaches, as the composed pointerdown, keydown, focusin
  // and wheel find them (closed ones through the element describe.targetOf()
  // finds in them), are listened on too, each once. A root hears such an
  // event only from its own tree: one of an element slotted into it passes
  // through it on its way to the element's own root, or to the window,
  // which hear it there.

  const ROOT_EVENTS = ['submit', 'scrollend', 'change'];
  const rootOf = Node.prototype.getRootNode;
  /** The listeners a root gets: its handler, for an event of the root's own tree only. */
  const rootHandlers = Object.fromEntries(
    ROOT_EVENTS.map((type) => [
      type,
      (event) => {
        let node = null;
        try {
          node = event.composedPath?.()[0] ?? event.target;
        } catch {
          node = null;
        }
        if (node instanceof Node && rootOf.call(node) === event.currentTarget) handlers[type](event);
      },
    ]),
  );
  let watched = new WeakSet();
  /** Weak references to the roots listened on, for unlisten(). */
  let watchedRoots = [];

  /** Listen on the shadow roots `el` is in, the innermost first, those not listened on yet. */
  function watchRoots(el) {
    try {
      for (let node = el, depth = 0; node instanceof Node && depth < 32; depth++) {
        const scope = rootOf.call(node);
        if (scope.nodeType !== 11) return;
        if (!watched.has(scope)) {
          watched.add(scope);
          for (const type of ROOT_EVENTS) scope.addEventListener(type, rootHandlers[type], LISTEN);
          watchedRoots.push(new WeakRef(scope));
          if (watchedRoots.length % 64 === 0) watchedRoots = watchedRoots.filter((ref) => ref.deref());
        }
        node = scope.host;
      }
    } catch {
      // A node the page took apart meanwhile: the action is recorded all the same.
    }
  }

  function unwatchRoots() {
    for (const ref of watchedRoots) {
      const scope = ref.deref();
      if (scope) for (const type of ROOT_EVENTS) scope.removeEventListener(type, rootHandlers[type], LISTEN);
    }
    watchedRoots = [];
    watched = new WeakSet();
  }

  /** What each listener measures, for stats(): calls, total and largest time, and the latest samples. */
  function measured(name, fn) {
    return (event) => {
      if (!alive()) return dispose();
      if (!event.isTrusted) return;
      const started = performance.now();
      try {
        fn(event);
      } catch {
        // A page the agent did not foresee must never be broken by it.
      }
      sample(name, performance.now() - started);
    };
  }

  /** A call of `name` that took `ms`, counted for stats(). */
  function sample(name, ms) {
    const s = (stats[name] ??= { n: 0, ms: 0, max: 0, samples: new Float32Array(SAMPLES) });
    s.samples[s.n % SAMPLES] = ms;
    s.n += 1;
    s.ms += ms;
    if (ms > s.max) s.max = ms;
  }

  const handlers = {
    pointerdown: measured('pointerdown', onPointerDown),
    click: measured('click', onClick),
    auxclick: measured('click', onClick),
    dblclick: measured('click', onClick),
    contextmenu: measured('click', onClick),
    submit: measured('submit', onSubmit),
    keydown: measured('keydown', onKeyDown),
    scrollend: measured('scrollend', onScrollEnd),
    focusin: measured('focusin', onFocusIn),
    focusout: measured('focusout', onFocusOut),
    input: measured('input', onInput),
    change: measured('change', onChange),
    pointerup: measured('pointerup', onPointerUp),
    dragstart: measured('dragstart', onDragStart),
    drop: measured('drop', onDrop),
    paste: measured('paste', onPaste),
    dragend: measured('dragend', onDragEnd),
    wheel: measured('wheel', onWheel),
    pageshow: measured('pageshow', onPageShow),
    pagehide: measured('pagehide', onHidden),
    visibilitychange: measured('visibilitychange', onHidden),
  };
  const LISTEN = { capture: true, passive: true };
  /** What a document's coming and going needs, which outlines alone listen for too. */
  const LIFECYCLE = new Set(['pageshow', 'pagehide', 'visibilitychange']);
  /** With Outlines and without Actions, besides those: what masks an outline (see onCredentialInput()). */
  const credentialHandlers = {
    focusin: measured('focusin', onCredentialFocus),
    input: measured('input', onCredentialInput),
    paste: handlers.paste,
  };
  /**
   * The listeners for what is recorded: all of them with Actions on, as
   * before arming says, and without, the lifecycle's and those that mask an
   * outline.
   */
  const listening = () =>
    config === null || config.actions
      ? Object.entries(handlers)
      : [...Object.entries(handlers).filter(([type]) => LIFECYCLE.has(type)), ...Object.entries(credentialHandlers)];
  function listen() {
    for (const [type, handler] of listening()) root.addEventListener(type, handler, LISTEN);
  }
  function unlisten() {
    for (const [type, handler] of [...Object.entries(handlers), ...Object.entries(credentialHandlers)]) root.removeEventListener(type, handler, LISTEN);
    unwatchRoots();
  }

  // --- the transport ---------------------------------------------------------------------

  /**
   * Send an action, with its document's URL: at once, with the scrolls
   * waiting before it, those deferred within their second included, so
   * that the worker gets them in order, or with `batched` within BATCH_MS.
   * `els` are the elements it describes, kept with it while it waits for a
   * port, so that what a pending subframe recorded can be checked against
   * the ignore list arming brings.
   */
  function send(item, els = [], { batched = false } = {}) {
    if (state !== 'armed' && state !== 'pending') return;
    if (config && !config.actions && item.kind !== 'gap') return;
    // The document's URL when it happened, which the worker checks it by:
    // a route can change before it is sent, as while the worker restarts.
    item.url ??= root.location.href;
    // Its name, which an outline that follows it gives.
    item.a ??= `${INSTANCE}:${++actionCount}`;
    const held = { item, els };
    if (batched) {
      batch.push(held);
      batchTimer ??= setTimeout(flushBatch, BATCH_MS);
      return;
    }
    // The scrolls deferred within their second go first, where they came to rest.
    for (const entry of [...deferred]) sendDeferred(entry);
    const all = batch.length ? [...batch, held] : [held];
    batch = [];
    clearTimeout(batchTimer);
    batchTimer = null;
    deliver(all);
  }

  function flushBatch() {
    clearTimeout(batchTimer);
    batchTimer = null;
    if (!batch.length) return;
    const all = batch;
    batch = [];
    deliver(all);
  }

  function deliver(all) {
    if (port && portReady) {
      try {
        port.postMessage({ t: 'acts', items: all.map((held) => held.item) });
        return;
      } catch {
        port = null;
        portReady = false;
      }
    }
    for (const held of all) hold(held);
    if (state === 'armed' && !port && !reconnectTimer) reconnectNow();
  }

  /** Keep an action while the worker cannot be reached, up to BUFFER_ITEMS or BUFFER_CHARS; what is over is counted for a gap. */
  function hold(held) {
    const chars = JSON.stringify(held.item).length;
    if (buffer.length >= BUFFER_ITEMS || bufferChars + chars > BUFFER_CHARS) {
      overflow ??= { since: held.item.at ?? Date.now(), dropped: 0, kinds: new Set() };
      overflow.dropped += 1;
      overflow.kinds.add(held.item.kind);
      return;
    }
    buffer.push(held);
    bufferChars += chars;
  }

  /**
   * An action held before arming said what to leave out, its targets
   * described again with the ignore list: one under it is ignored, and the
   * text of what is under it, which another element's name or row can
   * hold, is left out.
   */
  function refilter(held) {
    const [el, other] = held.els;
    if (held.item.target) held.item.target = again(el, held.item.target);
    // What was typed or picked there, now known to be never described, is not sent at all.
    if (held.item.target?.ignored && (held.item.kind === 'input' || held.item.kind === 'file')) return false;
    if (held.item.submitter) held.item.submitter = again(other, held.item.submitter);
    if (held.item.option) held.item.option = again(other, held.item.option);
    if (held.item.from) held.item.from = again(el, held.item.from);
    if (held.item.to) held.item.to = again(other, held.item.to);
  }

  /**
   * A descriptor made before the ignore list was known, made again with
   * it, where the action left it (its box and states as they were). An
   * element no longer in the document cannot be checked, and is ignored.
   */
  function again(el, was) {
    if (!config?.ignore.length || !was || was.ignored) return was;
    if (inIgnoredFrame()) return { ignored: true };
    if (!el || el.nodeType !== 1) return was;
    if (!el.isConnected) return { ignored: true };
    const now = describeEl(el);
    if (now.ignored) return now;
    delete now.rect;
    delete now.state;
    return { ...now, ...(was.rect ? { rect: was.rect } : {}), ...(was.state ? { state: was.state } : {}) };
  }

  function flushBuffer() {
    if (!port || !portReady) return;
    const items = buffer.map((held) => held.item);
    buffer = [];
    bufferChars = 0;
    if (overflow) {
      items.push({ kind: 'gap', reason: 'queue-full', since: overflow.since, dropped: overflow.dropped, kinds: [...overflow.kinds] });
      overflow = null;
    }
    if (items.length) port.postMessage({ t: 'acts', items });
  }

  function connect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (state !== 'armed' || port) return;
    if (!alive()) return dispose();
    let opened;
    try {
      opened = root.chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      return dispose();
    }
    port = opened;
    portReady = false;
    opened.onMessage.addListener((msg) => onPortMessage(opened, msg));
    opened.onDisconnect.addListener(() => onPortGone(opened));
    try {
      opened.postMessage(hello());
    } catch {
      onPortGone(opened);
    }
  }

  function reconnectNow() {
    attempt = 0;
    connect();
  }

  /** The worker's messages on the port: arm, disarm, final and sync. */
  function onPortMessage(from, msg) {
    if (from !== port) return;
    if (!alive()) return dispose();
    switch (msg?.t) {
      case 'arm': {
        // A page shown again from the back/forward cache is armed by the
        // capture recording then, which may record other streams than the
        // one that armed it, whose Stop never reached it: it listens for
        // what this one records.
        const was = config;
        configure(msg);
        if (config.snapshots) noteSheets();
        if (was && (was.actions !== config.actions || was.outlines !== config.outlines)) {
          unlisten();
          listen();
          if (!config.actions) forgetActions();
        }
        portReady = true;
        attempt = 0;
        flushLive();
        flushBuffer();
        if (heldOutline) sendOutline(heldOutline);
        if (heldSnap) sendSnap(heldSnap);
        // Storage read afresh: a worker that armed this port knows nothing of what it read before.
        if (config.storage) watchStorage();
        else unwatchStorage();
        if (loadOnArm) {
          loadOnArm = false;
          outlineAfter('load');
        }
        return;
      }
      case 'disarm':
        disarm();
        return;
      case 'final': {
        flushAll();
        finalOutline();
        const flushed = () => {
          try {
            from.postMessage({ t: 'flushed' });
          } catch {
            // Gone meanwhile.
          }
        };
        // Storage as it is at Stop, and the schemas, which take a moment to read.
        if (!watching) return flushed();
        readStorage();
        if (!config.schemas) return flushed();
        finalSchemas().then(flushed, flushed);
        return;
      }
      case 'idb':
        // The debugger said this origin's list of databases changed.
        if (watching && config.schemas) readSchemas();
        return;
      case 'sync': {
        // What a page sent waits for this in the worker: a credential's live
        // value still waiting goes, then the answer, after every value sent
        // before. It comes at every request and frame of the capture, so
        // nothing else is read for it.
        const started = performance.now();
        flushLive({ credentials: true });
        try {
          from.postMessage({ t: 'synced', n: msg.n });
        } catch {
          // Gone meanwhile.
        }
        sample('sync', performance.now() - started);
        return;
      }
      default:
    }
  }

  function onPortGone(from) {
    void root.chrome?.runtime?.lastError;
    if (from !== port) return;
    port = null;
    portReady = false;
    if (state !== 'armed') return;
    if (!alive()) return dispose();
    const wait = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
    attempt += 1;
    reconnectTimer = setTimeout(connect, wait);
  }

  // --- outlines ----------------------------------------------------------------------------
  //
  // A trigger starts a settle: a MutationObserver on the document, which is
  // settled once it has seen no change for QUIET_MS, or SETTLE_MS after the
  // trigger whatever it sees, as a page that animates never is. A trigger
  // during a settle takes its place, and the settle's end. The outline then
  // waits for its frame's last to be OUTLINE_MS old (twice as long, up to
  // OUTLINE_MAX_MS, after each that reached a budget), and for the page to be
  // idle, OUTLINE_IDLE_MS at most; one wanted meanwhile takes its place. Snapshot
  // now does not wait for a settle, and Stop waits for nothing.

  /** An outline, and a snapshot, after `reason`, of the action named `of`, once the page has settled. */
  function outlineAfter(reason, of = undefined) {
    if (state === 'pending' && reason === 'action') deferredOutline = { reason, of };
    if (state !== 'armed' || !(config?.outlines || config?.snapshots) || inIgnoredFrame()) return;
    // What the page changes after an action is its answer to the action, not
    // to a commit before it, as the commit an action makes first.
    if (reason === 'action') stopAnswer();
    if (reason === 'manual') {
      if (settling) skipped(settling);
      endSettle();
      clearTimeout(outlineTimer);
      outlineTimer = null;
      return outlineSoon({ reason, of }, 0);
    }
    if (settling) {
      if (settling.reason !== reason || settling.of !== of) skipped(settling);
      settling.reason = reason;
      settling.of = of;
      return;
    }
    settling = { reason, of, observer: null, quiet: null, deadline: null, stats: { added: 0, dialog: false, toggled: false } };
    try {
      settling.observer = new MutationObserver((records) => {
        if (!settling) return;
        if (config?.snapshots) noteMutations(settling.stats, records);
        clearTimeout(settling.quiet);
        settling.quiet = setTimeout(settled, QUIET_MS);
      });
      settling.observer.observe(root.document, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch {
      // A document that cannot be observed settles by time.
    }
    settling.quiet = setTimeout(settled, QUIET_MS);
    settling.deadline = setTimeout(settled, SETTLE_MS);
  }

  function endSettle() {
    if (!settling) return;
    settling.observer?.disconnect();
    clearTimeout(settling.quiet);
    clearTimeout(settling.deadline);
    settling = null;
  }

  /** The settle is over: the outline it waited for, once its time has come, and with snapshots on what follows it; without outlines, the snapshot at once. */
  function settled() {
    const done = settling;
    if (!done) return;
    endSettle();
    if (!config?.outlines) return snapAfter({ reason: done.reason, of: done.of, stats: done.stats }, null);
    outlineSoon({ reason: done.reason, of: done.of, stats: done.stats }, Math.max(0, lastOutline + outlineGap - performance.now()));
  }

  /** Take `want` once `wait` has passed and the page is idle: it replaces one waiting meanwhile. */
  function outlineSoon(want, wait) {
    if (wanted && (wanted.reason !== want.reason || wanted.of !== want.of)) skipped(wanted);
    wanted = want;
    if (outlineTimer || idleHandle !== null) return;
    outlineTimer = setTimeout(() => {
      outlineTimer = null;
      const run = () => {
        idleHandle = null;
        const next = wanted;
        wanted = null;
        if (next && state === 'armed') takeOutline(next.reason, next.of, next.stats);
      };
      // Each kind of id is cancelled by its own function: the two are numbered
      // apart, and the other's could cancel a timer of the same number.
      idleHandle = root.requestIdleCallback ? { id: root.requestIdleCallback(run, { timeout: OUTLINE_IDLE_MS }), idle: true } : { id: setTimeout(run, 0), idle: false };
    }, wait);
  }

  /**
   * The trigger `want` ({ reason, of }), whose outline is taken with a later
   * one's: it came before the page had settled after it, or while it
   * waited for its frame's pace. Said to the worker, which records it as an
   * outline skipped for the rate, naming what it followed (docs/events.md),
   * only on a port that is ready: it is never held, as it would take the
   * place of an outline held.
   */
  function skipped(want) {
    if (!port || !portReady || !config?.outlines) return;
    try {
      port.postMessage({ t: 'outline', item: { at: Date.now(), url: root.location.href, reason: want.reason, of: want.of, skipped: 'rate' } });
    } catch {
      // Gone meanwhile.
    }
  }

  /**
   * Nothing more is outlined: what was under way, and waiting, is dropped,
   * and so is one held for the port. Called when the document goes away,
   * at Stop and when disarmed: one held then would go, on the next port, to
   * the next capture, under its masking policy, or to the next arming.
   */
  function stopOutlines() {
    heldOutline = null;
    loadOnArm = false;
    endSettle();
    clearTimeout(outlineTimer);
    outlineTimer = null;
    if (idleHandle?.idle) root.cancelIdleCallback?.(idleHandle.id);
    else if (idleHandle) clearTimeout(idleHandle.id);
    idleHandle = null;
    wanted = null;
    deferredOutline = null;
    stopAnswer();
  }

  /**
   * After a commit of `field`, named `of`: a change the page makes elsewhere
   * in the document within INPUT_MS, as a filter that narrows a list, is its
   * answer, which is outlined.
   */
  function watchAnswer(field, of) {
    if (state !== 'armed' || !config?.outlines || !field?.el) return;
    stopAnswer();
    const within = (node) => (field.boxes ?? [field.el]).some((el) => el === node || Node.prototype.contains.call(el, node));
    try {
      const observer = new MutationObserver((records) => {
        if (!records.some((record) => !within(record.target))) return;
        stopAnswer();
        outlineAfter('input', of);
      });
      observer.observe(root.document, { subtree: true, childList: true, attributes: true, characterData: true });
      answering = { observer, timer: setTimeout(stopAnswer, INPUT_MS) };
    } catch {
      answering = null;
    }
  }

  function stopAnswer() {
    if (!answering) return;
    answering.observer.disconnect();
    clearTimeout(answering.timer);
    answering = null;
  }

  /**
   * Take an outline of this frame now and send it: { at, url, reason, of,
   * title, viewport, nodes, total, truncated }. One that reached a budget
   * doubles the time before the next.
   */
  function takeOutline(reason, of, settle = null) {
    if (!outliner || !config?.outlines || inIgnoredFrame()) return;
    let taken;
    try {
      taken = outliner.outline({ ignore: config.ignore, maskUrl: maskUrl(), mask: masks() });
    } catch {
      return;
    }
    sample('outline', taken.ms);
    lastOutline = performance.now();
    outlineGap = taken.truncated ? Math.min(OUTLINE_MAX_MS, outlineGap * 2) : outlineGap;
    sendOutline({
      at: Date.now(),
      url: root.location.href,
      reason,
      of,
      title: taken.title,
      viewport: taken.viewport,
      nodes: taken.nodes,
      total: taken.total,
      truncated: taken.truncated,
      // Whether it is shown, for the screenshot that follows a top frame's outline.
      visible: root.document.visibilityState === 'visible',
    });
    snapAfter({ reason, of, stats: settle }, taken.nodes);
  }

  /** An outline to the worker, or held, the latest only, until the port is back. */
  function sendOutline(item) {
    if (port && portReady) {
      heldOutline = null;
      try {
        port.postMessage({ t: 'outline', item });
        return;
      } catch {
        port = null;
        portReady = false;
      }
    }
    heldOutline = item;
    if (state === 'armed' && !port && !reconnectTimer) reconnectNow();
  }

  /** Stop: the frame as it is now, taken at once, after what the agent held. */
  function finalOutline() {
    if (state !== 'armed' || !config?.outlines) return;
    stopOutlines();
    takeOutline('stop');
  }

  // --- snapshots ---------------------------------------------------------------------------
  //
  // The top frame asks for a snapshot after a settle; the worker takes it,
  // surveying the tab's frames with snapInfo() and having each chosen frame
  // serialize itself with snapshot(), through chrome.scripting.

  /** What a settle's changes say, for an action's snapshot: elements added, a dialog shown, an element holding many toggled. */
  function noteMutations(seen, records) {
    if (seen.added >= SNAP_ELEMENTS && seen.dialog && seen.toggled) return;
    for (const record of records) {
      if (record.type === 'childList') {
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (seen.added < SNAP_ELEMENTS) seen.added += 1 + elementsUpTo(node, SNAP_ELEMENTS);
          if (!seen.dialog && isDialog(node)) seen.dialog = true;
        }
      } else if (record.type === 'attributes' && TOGGLES.has(record.attributeName)) {
        const el = record.target;
        if (!seen.dialog && isDialog(el)) seen.dialog = true;
        if (!seen.toggled && elementsUpTo(el, SNAP_ELEMENTS) >= SNAP_ELEMENTS) seen.toggled = true;
      }
    }
  }

  /** How many elements `el` holds, counted up to `max`. */
  function elementsUpTo(el, max) {
    let n = 0;
    const stack = [el.firstElementChild];
    while (stack.length && n < max) {
      const node = stack.pop();
      if (!node) continue;
      n += 1;
      stack.push(node.nextElementSibling, node.firstElementChild);
    }
    return n;
  }

  const isDialog = (el) => el.localName === 'dialog' || /^(?:dialog|alertdialog|alert)$/.test(String(el.getAttribute?.('role') ?? '').trim());

  /** Whether an outline differs from the one before by SNAP_NODES nodes or more, or shows a surface it did not. */
  function outlineChanged(before, after) {
    if (!before) return true;
    const key = (n) => JSON.stringify([n.d, n.role, n.name, n.value, n.text, n.state]);
    const counts = new Map();
    for (const node of before) counts.set(key(node), (counts.get(key(node)) ?? 0) + 1);
    let differ = 0;
    for (const node of after) {
      const k = key(node);
      const left = counts.get(k);
      if (left) counts.set(k, left - 1);
      else differ += 1;
    }
    for (const left of counts.values()) differ += left;
    if (differ >= SNAP_NODES) return true;
    const surfaces = (nodes) => new Set(nodes.filter((n) => SURFACES.has(n.role)).map(key));
    const shown = surfaces(before);
    for (const k of surfaces(after)) if (!shown.has(k)) return true;
    return false;
  }

  /**
   * After a settle, and its outline (`nodes`, or null without outlines):
   * ask for a snapshot when `want` is a load, a route change, or an action
   * that changed what the page shows. A load waits until the page is shown,
   * and for its fonts, a second at most.
   */
  function snapAfter(want, nodes) {
    if (state !== 'armed' || !config?.snapshots || !isTop) return;
    if (want.reason !== 'load' && want.reason !== 'route' && want.reason !== 'action') return;
    if (want.reason === 'action') {
      const changed = nodes ? outlineChanged(snapNodes, nodes) : Boolean(want.stats && (want.stats.added >= SNAP_ELEMENTS || want.stats.dialog || want.stats.toggled));
      if (!changed) return;
    }
    if (nodes) snapNodes = nodes;
    const item = () => ({ at: Date.now(), url: root.location.href, reason: want.reason, of: want.of, visible: root.document.visibilityState === 'visible' });
    if (want.reason !== 'load') return sendSnap(item());
    const shown = () => {
      let timer;
      Promise.race([root.document.fonts?.ready, new Promise((resolve) => (timer = setTimeout(resolve, FONTS_MS)))])
        .catch(() => {})
        .then(() => {
          clearTimeout(timer);
          if (state === 'armed' && config?.snapshots) sendSnap(item());
        });
    };
    // A hidden tab takes its load's snapshot when it is next shown.
    if (root.document.visibilityState === 'hidden') {
      const onShown = () => {
        if (root.document.visibilityState !== 'visible') return;
        root.document.removeEventListener('visibilitychange', onShown);
        shown();
      };
      root.document.addEventListener('visibilitychange', onShown);
      return;
    }
    shown();
  }

  /** A snapshot asked of the worker, or held, the latest only, until the port is back. */
  function sendSnap(item) {
    if (port && portReady) {
      heldSnap = null;
      try {
        port.postMessage({ t: 'snap', item });
        return;
      } catch {
        port = null;
        portReady = false;
      }
    }
    heldSnap = item;
    if (state === 'armed' && !port && !reconnectTimer) reconnectNow();
  }

  function noteSheets() {
    snapshotter?.noteSheets(root.document);
    if (root.document.readyState !== 'complete') root.addEventListener('load', () => snapshotter?.noteSheets(root.document), { once: true });
  }

  /**
   * This frame's frames, for the worker's survey: for each <iframe> and
   * <frame> of its document, in shadow roots too, the index of the window it
   * shows in window.frames, its box, whether it is shown in this frame's
   * viewport, its URL, and whether this frame can read its document, for one
   * that has no agent of its own.
   */
  function childFrames() {
    const doc = root.document;
    const out = [];
    if (!root.frames.length || !doc.documentElement) return out;
    const index = new Map();
    for (let i = 0; i < root.frames.length; i++) index.set(root.frames[i], i);
    const scopes = [doc.documentElement];
    let looked = 0;
    const vw = root.innerWidth;
    const vh = root.innerHeight;
    while (scopes.length && out.length < 200) {
      const scope = scopes.pop();
      const walker = doc.createTreeWalker(scope, 1 /* NodeFilter.SHOW_ELEMENT */);
      for (let el = scope.nodeType === 1 ? scope : walker.nextNode(); el; el = walker.nextNode()) {
        if (++looked > FRAMES_SCAN) return out;
        const tag = el.localName;
        if (tag === 'iframe' || tag === 'frame') {
          let shownIn = null;
          try {
            shownIn = el.contentWindow;
          } catch {
            shownIn = null;
          }
          const i = shownIn ? index.get(shownIn) : undefined;
          if (i === undefined) continue;
          const box = el.getBoundingClientRect();
          let visible = false;
          try {
            visible = el.checkVisibility() && box.right > 0 && box.bottom > 0 && box.left < vw && box.top < vh;
          } catch {
            visible = false;
          }
          let url = el.src || (el.hasAttribute('srcdoc') ? 'about:srcdoc' : 'about:blank');
          let readable = false;
          try {
            const inner = el.contentDocument;
            if (inner) {
              readable = true;
              url = inner.URL;
            }
          } catch {
            readable = false;
          }
          out.push({ i, w: Math.round(box.width), h: Math.round(box.height), shown: visible, url: String(url).slice(0, 2048), readable });
        }
        const shadow = el.shadowRoot ?? (el.localName.includes('-') ? root.chrome?.dom?.openOrClosedShadowRoot?.(el) : null);
        if (shadow) scopes.push(shadow);
      }
    }
    return out;
  }

  /** The worker's survey of a tab's frames: what this frame is, and its frames. Read-only, armed or not. */
  function snapInfo() {
    return {
      path: framePath(),
      url: root.location.href,
      top: isTop,
      touched,
      visible: root.document.visibilityState === 'visible',
      prerendering: Boolean(root.document.prerendering),
      children: childFrames(),
    };
  }

  /**
   * A snapshot of this frame, as the worker asks for it: { nonce, cacheKey,
   * mask, ignore, canvasPixels, chars, moved, adopt }, `chars` the most
   * characters a document may take when one upload carries less than
   * LIMITS.chars, `moved` where a redirect served each of the page's
   * stylesheets it moved from (take() in page/snapshot.js),
   * `adopt` the indexes in window.frames
   * of frames of this frame's origin that have no agent of their own, which
   * it serializes too. Resolves to { results: [...] }, each with its path.
   * Never in a page being prerendered, and nothing of a frame that is all
   * inside an element never described.
   */
  async function snapshotOf(req) {
    if (!snapshotter || root.document.prerendering || !req || typeof req !== 'object') return null;
    const nonce = String(req.nonce ?? '');
    if (!/^[A-Za-z0-9]{8,64}$/.test(nonce)) return null;
    const masked = req.mask !== false;
    const ignore = describe.ignoreSelectors(Array.isArray(req.ignore) ? req.ignore : []);
    if (!isTop && config?.frameIgnored) return { results: [] };
    const options = {
      nonce,
      cacheKey: String(req.cacheKey ?? ''),
      ignore,
      maskUrl: masked ? mask?.maskUrl ?? null : null,
      mask: masked,
      canvasPixels: Number.isSafeInteger(req.canvasPixels) && req.canvasPixels >= 0 ? req.canvasPixels : snapshotter.LIMITS.canvasPixels,
      moved: req.moved && typeof req.moved === 'object' ? req.moved : null,
      // What one upload carries of a document, when it is less than the walk's own budget.
      limits: Number.isSafeInteger(req.chars) && req.chars > 0 && req.chars < snapshotter.LIMITS.chars ? { ...snapshotter.LIMITS, chars: req.chars } : snapshotter.LIMITS,
    };
    const path = framePath();
    const taken = snapshotter.take({ ...options, path });
    sample('snapshot', taken.ms);
    const results = [{ ...(await snapshotter.finish(taken)), path }];
    for (const i of Array.isArray(req.adopt) ? req.adopt.slice(0, 8) : []) {
      if (!Number.isSafeInteger(i) || i < 0 || i >= root.frames.length) continue;
      let doc = null;
      try {
        doc = root.frames[i].document;
      } catch {
        doc = null;
      }
      if (!doc?.documentElement) continue;
      const inner = snapshotter.take({ ...options, doc, path: [...path, i] });
      results.push({ ...(await snapshotter.finish(inner)), path: [...path, i] });
    }
    return { results };
  }

  // --- the namespace ---------------------------------------------------------------------

  // --- storage ---------------------------------------------------------------------
  //
  // With Storage on, the agent reads its frame's localStorage and
  // sessionStorage (page/storage.js) once the port is armed, as a baseline,
  // and then about once a second, sending only what changed since the last
  // read the worker was sent; again as the page is hidden or goes, and at
  // Stop. A read while the port is down is put off, so that nothing read is
  // lost. It reads the schemas of its origin's databases a second after its
  // document has loaded, when the page opens and upgrades its own, when the
  // worker says the list of databases changed, and at Stop: only the lowest
  // armed frame of its origin in the tab, as the worker says when it arms.

  // With Mask credentials on, what the page stores is masked here first, by
  // every value a credential field of this document held, as typed, kept
  // for the document's life, however short: a page that stores a password
  // field at each input stores each of its states, which a read can catch
  // at any one, its first characters too, and nothing of them is in the
  // worker after a restart, nor of what was typed before Start. A stored
  // value that is one, however short, as it is, URI-encoded, JSON-escaped or
  // as JSON.stringify() writes it, quotes and all, is sent as { masked:
  // reason } (mask.storedReason()); one that holds one of at least
  // mask.LIVE_MIN characters, in any form the masker reads a request body's
  // values in (a JSON leaf, escapes and all, a form's or a query's field,
  // XML, text), a JSON string read as JSON, has it masked there by the
  // masker itself (mask.maskStored()), the rest of its bytes as they were,
  // and is sent as { text }; one that still holds one of 6 characters or
  // more as typed, where no reading reaches it (XML in a JSON leaf, JSON
  // three deep, a key), is masked whole. Either carries the fingerprint of what
  // was stored (page/storage.js), so that the worker tells one state
  // written over another. The worker masks the rest as before, by the
  // values typed in other frames too, and by the names of credentials and
  // card numbers, which the agent leaves to it. That runs on the page's
  // main thread: a value goes to the masker only when one linear look at
  // its escapes says it could hold a typed value (mask.mayHoldLive()), and
  // each that does is timed, as `storage-mask` in stats().

  /** The values credential fields of this document held, as typed, the latest last: value -> reason. */
  const typedStates = new Map();
  /** typedStates as mask.liveValues() makes them, made again when it changes. */
  let typedLive = null;
  const TYPED_KEPT = 500;

  /** Keep what a credential field holds now; true when it is a value not kept before. */
  function noteTyped(field) {
    const value = valueOf(field);
    if (!value || value.length > LIVE_CHARS) return false;
    const reason = reasonOf(field, value);
    if (!reason) return false;
    const known = typedStates.has(value);
    if (typedStates.get(value) === reason) return false;
    typedStates.delete(value);
    typedStates.set(value, reason);
    while (typedStates.size > TYPED_KEPT) typedStates.delete(typedStates.keys().next().value);
    typedLive = null;
    return !known;
  }

  /**
   * The credentials the page's fields hold now, typed before Start, or
   * filled in by a password manager: kept, and one not kept before sent to
   * the worker as a live value too, which masks what the agents of other
   * tabs of the origin read of the storage they share.
   */
  function noteFilled() {
    for (const input of fillable()) {
      const field = fieldFrom(input);
      if (field?.kind === 'text' && noteTyped(field)) live(field);
    }
  }

  /** A value the page stored, masked by what credential fields of this document held (see above). */
  function maskStored(value) {
    if (typeof value !== 'string' || !typedStates.size || !masks()) return value;
    // With what tells the worker one state written over another.
    const masked = (reason) => ({ masked: reason, fingerprint: storageReader.fingerprint(value) });
    const reason = typedStates.get(value) ?? typedStates.get(value.trim());
    if (reason) return masked(reason);
    if (typeof mask?.storedReason !== 'function') return value;
    typedLive ??= mask.liveValues([...typedStates].map(([v, r]) => ({ value: v, reason: r })));
    // One however short, URI-encoded, as a JSON string or JSON-escaped.
    const whole = mask.storedReason(value, typedLive, typedStates);
    if (whole) return masked(whole);
    // What the masker would find a typed value in, it masks, however it is
    // written: the masker says which values those may be, rather than a look
    // for the values as they were typed, which misses one written encoded.
    if (!mask.mayHoldLive(value, typedLive)) return value;
    // By the values typed alone: the worker masks by the names of credentials and card numbers after.
    const started = performance.now();
    const r = mask.maskStored(value, typedLive, { liveOnly: true });
    sample('storage-mask', performance.now() - started);
    if (r?.masked) return masked(r.masked);
    return r ? { text: r.text, fingerprint: storageReader.fingerprint(value) } : value;
  }

  /** Start, or start afresh: a baseline of each area, its schemas once the page has loaded, and a read every so often. */
  function watchStorage() {
    if (!storageReader) return;
    const was = watching;
    clearTimeout(was?.timer);
    clearTimeout(was?.schemaTimer);
    if (was?.onLoad) root.removeEventListener('load', was.onLoad);
    watching = { last: {}, timer: null, wait: storageReader.LIMITS.pollMs, reads: null, schemaTimer: null, onLoad: null };
    readStorage();
    if (config.schemas) schemasAfterLoad();
  }

  /** The schemas, read LIMITS.schemaDelayMs after the document has loaded. */
  function schemasAfterLoad() {
    const w = watching;
    const later = () => {
      w.onLoad = null;
      if (watching === w) w.schemaTimer = setTimeout(readSchemas, storageReader.LIMITS.schemaDelayMs);
    };
    if (root.document.readyState === 'complete') return later();
    w.onLoad = later;
    root.addEventListener('load', later, { once: true });
  }

  function unwatchStorage() {
    if (!watching) return;
    clearTimeout(watching.timer);
    clearTimeout(watching.schemaTimer);
    if (watching.onLoad) root.removeEventListener('load', watching.onLoad);
    watching = null;
  }

  /**
   * Read each area, and send its baseline, or what changed since the last
   * read sent; then wait for the next. Not while the frame is inside an
   * element never described, which a page can move it into.
   */
  function readStorage() {
    if (!watching) return;
    clearTimeout(watching.timer);
    watching.timer = null;
    if (port && portReady && !inIgnoredFrame()) {
      const started = performance.now();
      const at = Date.now();
      try {
        // What a password manager filled in meanwhile, with events of its own.
        if (masks()) noteFilled();
        for (const area of storageReader.AREAS) {
          const now = storageReader.read(area);
          if (!now) continue;
          const last = watching.last[area];
          const item = last ? { at, area, ops: storageReader.diff(last, now) } : { at, area, op: 'baseline', items: storageReader.pairs(now.items), total: now.total };
          if (item.ops && !item.ops.length) {
            watching.last[area] = now;
            continue;
          }
          if (item.items) item.items = item.items.map(([key, value]) => [key, maskStored(value)]);
          else for (const op of item.ops) if (op.op === 'set') op.value = maskStored(op.value);
          port.postMessage({ t: 'storage', item });
          watching.last[area] = now;
        }
      } catch {
        // A port gone meanwhile: read again once it is back, from the last sent.
      }
      const ms = performance.now() - started;
      sample('storage', ms);
      const { pollMs, maxMs, share } = storageReader.LIMITS;
      watching.wait = Math.min(maxMs, Math.max(pollMs, ms / share));
    }
    // Hidden, a page is read less often: it changes its storage less, and timers run late.
    const wait = root.document.visibilityState === 'hidden' ? storageReader.LIMITS.maxMs : watching.wait;
    watching.timer = setTimeout(readStorage, wait);
  }

  /** The schema reads of `w`, made when first wanted: each report sent while `w` is what is watched, the port is up, and the frame is not inside an element never described. */
  function schemaReadsOf(w) {
    w.reads ??= storageReader.schemaReads(
      (report) => {
        if (watching === w && port && portReady && !inIgnoredFrame()) port.postMessage({ t: 'idb', item: { at: Date.now(), ...report } });
      },
      { held: (ms) => sample('schema-hold', ms) },
    );
    return w.reads;
  }

  /** Read the origin's schemas and send them: one read at a time, another after it when asked meanwhile. */
  function readSchemas() {
    if (!watching || inIgnoredFrame()) return Promise.resolve();
    clearTimeout(watching.schemaTimer);
    watching.schemaTimer = null;
    return schemaReadsOf(watching).read();
  }

  /**
   * At Stop: the schemas as they are, waited for at most FINAL_SCHEMAS_MS.
   * A read started at once, alongside one under way, which listed the
   * databases before and may miss the last change.
   */
  function finalSchemas() {
    if (!watching || inIgnoredFrame()) return Promise.resolve();
    clearTimeout(watching.schemaTimer);
    watching.schemaTimer = null;
    const reading = schemaReadsOf(watching).fresh();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, FINAL_SCHEMAS_MS);
      reading.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /**
   * What the listeners cost, per listener, and the answers to the worker's
   * syncs (`sync`): calls, mean, median, 95th percentile and largest, in
   * milliseconds, as performance.now() measures them, which Chrome rounds to
   * 0.1 ms in a page that is not cross-origin isolated. With `reset`,
   * counted afresh from then on.
   */
  function statsOf({ reset = false } = {}) {
    const out = {};
    for (const [name, s] of Object.entries(stats)) {
      const kept = [...s.samples.slice(0, Math.min(s.n, SAMPLES))].sort((a, b) => a - b);
      const at = (q) => (kept.length ? kept[Math.min(kept.length - 1, Math.floor(q * kept.length))] : 0);
      out[name] = { n: s.n, mean: s.n ? s.ms / s.n : 0, p50: at(0.5), p95: at(0.95), max: s.max };
      if (reset) delete stats[name];
    }
    return out;
  }

  const api = Object.freeze({
    alive: () => state !== 'disposed' && alive(),
    nudge() {
      if (state === 'armed' && !port) reconnectNow();
      else if (state === 'dormant' && (isTop || said)) sayHello();
    },
    dispose,
    state: () => ({
      state,
      port: Boolean(port),
      ready: portReady,
      held: buffer.length,
      live: liveQueue.size,
      top: isTop,
      frameIgnored: inIgnoredFrame(),
      outlines: Boolean(config?.outlines),
      settling: Boolean(settling),
      storage: Boolean(watching),
      gap: outlineGap,
    }),
    stats: statsOf,
    /**
     * For the worker, before it arms a frame below this one: this frame's
     * path, and the indexes in window.frames of its frames whose element
     * `selectors` (the pageIgnore list) keep out. Read-only, dormant or not.
     */
    frames: (selectors) => ({ path: framePath(), ignored: describe.ignoredFrames(describe.ignoreSelectors(selectors)) }),
    /** For the worker's snapshots (see snapInfo(), snapshotOf() and page/snapshot.js's done()). */
    snapInfo,
    snapshot: snapshotOf,
    snapDone: (nonce, digests) => snapshotter?.done(String(nonce ?? ''), digests),
  });
  root[NAMESPACE] = api;

  try {
    root.chrome.runtime.onMessage.addListener(onMessage);
  } catch {
    return dispose();
  }
  if (!isTop) {
    addTriggers();
  } else if (root.document.prerendering) {
    // A page Chrome prerenders says hello once it is shown.
    root.document.addEventListener('prerenderingchange', () => sayHello(), { once: true });
  } else {
    sayHello();
  }
})(globalThis);
