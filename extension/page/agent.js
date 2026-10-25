// The page agent: what a person does on a page, recorded from inside it.
// A content script in the extension's isolated world, which page scripts
// cannot see or reach, run in every frame (cross-origin, about:blank and
// srcdoc frames too) after mask.js and page/describe.js. It records clicks,
// form submits, keys and scrolls, each with a description of its target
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
// It sends no value a person typed, and no keystroke that types one: keys
// are the named ones (Enter, Tab, the arrows ...) and chords with Ctrl or
// Meta, and in a field whose value is a credential only Enter and Tab.
// Typed values are a later version's.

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
  const NAMED_KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']);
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
  const stats = {};

  function alive() {
    try {
      return Boolean(root.chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  /** The time of an event on the wall clock the entries use: from the event's own timestamp, which does not drift. */
  const timeOf = (event) => Date.now() - (performance.now() - event.timeStamp);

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
    if (state === 'dormant') listen();
    state = 'armed';
    // The password fields there are, before a show-password toggle can make them text.
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', () => describe.notePasswords(root.document), { once: true });
    else describe.notePasswords(root.document);
    // What a pending subframe recorded before it knew what to leave out,
    // and the pointerdown whose click is still to come.
    for (const held of [...buffer, ...batch]) refilter(held);
    if (pointer) pointer.target = again(pointer.el, pointer.target);
    connect();
  }

  function configure(answer) {
    config = {
      boot: typeof answer.boot === 'string' ? answer.boot : null,
      mask: answer.policy?.maskCredentials !== false,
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
        return;
      default:
    }
  }

  // A subframe says hello on its first trusted interaction, and records it.
  const TRIGGERS = ['pointerdown', 'keydown', 'focusin'];
  function onTrigger(event) {
    if (!alive()) return dispose();
    if (!event.isTrusted || state !== 'dormant') return;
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

  /** The descriptor of an element an action names, or only that it is ignored, in a frame under the ignore list. */
  function describeEl(el) {
    return inIgnoredFrame() ? { ignored: true } : describe.describe(el, describeOptions());
  }

  function onPointerDown(event) {
    if (event.isPrimary === false) return;
    const point = [event.clientX, event.clientY];
    const el = describe.targetOf(event, { point });
    watchRoots(el);
    // A click on a form's show-password toggle: its password fields first.
    describe.notePasswords(el?.closest?.('form') ?? el);
    pointer = { at: timeOf(event), x: event.clientX, y: event.clientY, button: event.button, target: describeEl(el), el, when: performance.now() };
  }

  /** click, auxclick, dblclick and contextmenu: one click event each, the target as pointerdown found it. */
  function onClick(event) {
    // The second click of a double click, with count 2, says it; a right
    // click's contextmenu says what its auxclick would.
    if (event.type === 'dblclick' || (event.type === 'auxclick' && event.button === 2)) return;
    const menu = event.type === 'contextmenu';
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
    send(
      {
        kind: 'click',
        at: p?.at ?? timeOf(event),
        button: event.button,
        count: menu ? undefined : event.detail,
        x: fromPointer ? (p?.x ?? event.clientX) : undefined,
        y: fromPointer ? (p?.y ?? event.clientY) : undefined,
        target,
      },
      [el],
    );
  }

  function onSubmit(event) {
    const form = event.composedPath?.()[0] ?? event.target;
    if (!form || form.localName !== 'form') return;
    const submitter = event.submitter ?? null;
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
    send(
      {
        kind: 'submit',
        at: timeOf(event),
        method,
        action,
        override,
        target: describeEl(form),
        submitter: submitter ? describeEl(submitter) : undefined,
      },
      [form, submitter],
    );
  }

  function onKeyDown(event) {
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
    if (describe.fieldReason(el) && event.key !== 'Enter' && event.key !== 'Tab') return;
    const mods = [];
    if (event.ctrlKey) mods.push('ctrl');
    if (event.altKey) mods.push('alt');
    if (event.shiftKey) mods.push('shift');
    if (event.metaKey) mods.push('meta');
    send({ kind: 'key', at: timeOf(event), key: event.key, mods, target: describeEl(el) }, [el]);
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

  /** Every deferred scroll into the batch, and the batch to the worker: what the agent holds, sent. */
  function flushAll() {
    for (const entry of [...deferred]) sendDeferred(entry);
    flushBatch();
  }

  /** The page goes away, or out of sight, where a timer may never fire again: what is held goes now. */
  function onHidden(event) {
    if (event.type === 'visibilitychange' && root.document.visibilityState !== 'hidden') return;
    flushAll();
  }

  function onPageShow(event) {
    // Back from the back/forward cache, whose page Chrome cut off from the worker.
    if (event.persisted && state === 'armed' && !port) reconnectNow();
  }

  function onFocusIn(event) {
    const el = describe.targetOf(event);
    watchRoots(el);
    describe.notePasswords(el);
  }

  /** A wheel turned over a scroller: its shadow roots listened on before its first scrollend, with nothing clicked in them first. */
  function onWheel(event) {
    watchRoots(describe.targetOf(event, { point: [event.clientX, event.clientY] }));
  }

  // --- shadow roots ------------------------------------------------------------------------
  //
  // submit and scrollend are not composed: fired in a shadow root, their
  // path ends at the root, and the window never sees them. So the roots a
  // person reaches, as the composed pointerdown, keydown, focusin and wheel
  // find them (closed ones through the element describe.targetOf() finds in
  // them), are listened on too, each once.

  const ROOT_EVENTS = ['submit', 'scrollend'];
  const rootOf = Node.prototype.getRootNode;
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
          for (const type of ROOT_EVENTS) scope.addEventListener(type, handlers[type], LISTEN);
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
      if (scope) for (const type of ROOT_EVENTS) scope.removeEventListener(type, handlers[type], LISTEN);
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
      const ms = performance.now() - started;
      const s = (stats[name] ??= { n: 0, ms: 0, max: 0, samples: new Float32Array(SAMPLES) });
      s.samples[s.n % SAMPLES] = ms;
      s.n += 1;
      s.ms += ms;
      if (ms > s.max) s.max = ms;
    };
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
    wheel: measured('wheel', onWheel),
    pageshow: measured('pageshow', onPageShow),
    pagehide: measured('pagehide', onHidden),
    visibilitychange: measured('visibilitychange', onHidden),
  };
  const LISTEN = { capture: true, passive: true };
  function listen() {
    for (const [type, handler] of Object.entries(handlers)) root.addEventListener(type, handler, LISTEN);
  }
  function unlisten() {
    for (const [type, handler] of Object.entries(handlers)) root.removeEventListener(type, handler, LISTEN);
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
    // The document's URL when it happened, which the worker checks it by:
    // a route can change before it is sent, as while the worker restarts.
    item.url ??= root.location.href;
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
    if (held.item.submitter) held.item.submitter = again(other, held.item.submitter);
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

  function onPortMessage(from, msg) {
    if (from !== port) return;
    if (!alive()) return dispose();
    switch (msg?.t) {
      case 'arm':
        configure(msg);
        portReady = true;
        attempt = 0;
        flushBuffer();
        return;
      case 'disarm':
        disarm();
        return;
      case 'final':
        flushAll();
        try {
          from.postMessage({ t: 'flushed' });
        } catch {
          // Gone meanwhile.
        }
        return;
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

  // --- the namespace ---------------------------------------------------------------------

  /**
   * What the listeners cost, per listener: calls, mean, median, 95th
   * percentile and largest, in milliseconds, as performance.now() measures
   * them, which Chrome rounds to 0.1 ms in a page that is not
   * cross-origin isolated. With `reset`, counted afresh from then on.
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
    state: () => ({ state, port: Boolean(port), ready: portReady, held: buffer.length, top: isTop, frameIgnored: inIgnoredFrame() }),
    stats: statsOf,
    /**
     * For the worker, before it arms a frame below this one: this frame's
     * path, and the indexes in window.frames of its frames whose element
     * `selectors` (the pageIgnore list) keep out. Read-only, dormant or not.
     */
    frames: (selectors) => ({ path: framePath(), ignored: describe.ignoredFrames(describe.ignoreSelectors(selectors)) }),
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
