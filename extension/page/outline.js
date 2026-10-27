// Outlines: what a frame shows a person, as the structure a reader of the
// page would name, for an `outline` event (docs/events.md#outline): its
// landmarks and headings, its forms, every control it shows with what that
// control holds, its dialogs and live regions with their text, the first
// rows of its tables and the first items of its lists, as a flat list of
// nodes, each with its depth. Part of the page agent: a classic script run
// in the extension's isolated world after page/describe.js, whose roles,
// names, states and credential rules it uses, and before page/agent.js,
// which decides when to take one. It defines globalThis.netcaptureOutline
// and nothing else, and reads the page without changing it.
//
// The walk follows the flat tree, as the page renders it: open shadow roots,
// closed ones (through chrome.dom, on custom elements, as descriptors find
// them), and slots through what is assigned to them. It keeps an element
// only when Chrome renders it (checkVisibility()) and it is neither
// aria-hidden nor inert, and never a hidden input, and reads the names and
// text it keeps the same way, leaving out what CSS hides inside them (see
// textOf() in page/describe.js, with `shown`); what an element never
// described (pageIgnore) holds is left out, with a node that says one is
// there. It is bounded: at most LIMITS.elements elements walked,
// LIMITS.nodes nodes kept, LIMITS.bytes of nodes and LIMITS.ms of the main
// thread, after which it stops and says which it reached (`truncated`).
// Past the first LIMITS.siblings siblings of one role, and past a table's
// first LIMITS.rows rows, the rest are counted and not walked, so that a
// long list costs little more than a short one
// (docs/extension.md#what-an-outline-costs).
// What it gives for the same page is the same, so that the agent can tell
// an outline from the one before.
//
// A value is what a field holds, under the masking policy: with Mask
// credentials on, the value of a field that holds a credential (by what it
// is, what it is called, or what it holds; page/describe.js) is
// {masked: reason}, with no length. Text is the page's own words, not
// masked: data, never instructions.

(function (root) {
  'use strict';

  const D = root.netcaptureDescribe;
  if (!D) return;

  /** What one outline may take: elements walked, nodes kept, bytes of nodes, milliseconds; rows of a table, siblings of one role; characters. */
  const LIMITS = Object.freeze({
    elements: 20_000,
    nodes: 2_000,
    bytes: 250_000,
    ms: 30,
    rows: 20,
    siblings: 50,
    text: 120,
    value: 200,
    href: 200,
    frame: 300,
    message: 160,
  });

  /** How an outline reads names and text: only what Chrome renders, as it keeps only elements it renders. */
  const SHOWN = Object.freeze({ shown: true });

  const ELEMENT = 1;
  const TEXT = 3;
  const FRAGMENT = 11;

  const getAttribute = Element.prototype.getAttribute;
  const hasAttribute = Element.prototype.hasAttribute;
  const matches = Element.prototype.matches;
  const rectOf = Element.prototype.getBoundingClientRect;
  const checkVisibility = Element.prototype.checkVisibility;
  const attr = (el, name) => getAttribute.call(el, name);
  const has = (el, name) => hasAttribute.call(el, name);

  /** Elements never kept, and never walked into: what is not the page's text or controls, or is drawn rather than written. */
  const SKIP = new Set([
    'script', 'style', 'template', 'noscript', 'head', 'meta', 'link', 'title', 'base', 'svg', 'math', 'canvas', 'video',
    'audio', 'picture', 'img', 'br', 'wbr', 'hr', 'source', 'track', 'map', 'area', 'object', 'embed', 'param',
  ]);
  /** Roles kept as landmarks. */
  const LANDMARKS = new Set(['main', 'navigation', 'banner', 'contentinfo', 'complementary', 'region', 'search']);
  /** Roles a person acts on, kept with their name, value, state and box. */
  const CONTROLS = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
    'treeitem', 'combobox', 'slider', 'spinbutton', 'textbox', 'searchbox', 'progressbar', 'meter', 'scrollbar',
  ]);
  /** Roles kept as what holds others: lists, menus, tabs, tables, trees. */
  const CONTAINERS = new Set(['list', 'listbox', 'menu', 'menubar', 'tablist', 'tabpanel', 'toolbar', 'tree', 'table', 'grid', 'treegrid', 'radiogroup']);
  /** Roles of regions whose text is said as it changes, kept with it. */
  const LIVE = new Set(['alert', 'status', 'log', 'marquee', 'timer']);
  const DIALOGS = new Set(['dialog', 'alertdialog']);
  /** Roles named by their content, whose text is their name: what is inside is not text again. */
  const NAMED_BY_CONTENT = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'heading', 'row']);
  /** Roles whose text is what a person typed or chose. */
  const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
  /** Elements whose role, without a role attribute, is their element's alone. */
  const RUN_TAGS = new Set(['li', 'tr', 'option', 'dt', 'dd', 'article']);
  /** The input types whose role says what they are, which a node does not repeat. */
  const PLAIN_TYPES = new Set(['text', 'checkbox', 'radio', 'range', 'search', 'number', 'button']);
  /** Elements whose text names something else, and is no text of its own. */
  const NAMING = new Set(['label', 'legend', 'caption', 'summary', 'figcaption', 'option', 'optgroup', 'datalist', 'select', 'textarea', 'button']);

  /** `text` with its runs of white space made one space, trimmed, and cut to `max` characters, never inside a surrogate pair. */
  function clean(text, max) {
    const flat = String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (flat.length <= max) return flat;
    const cut = flat.slice(0, max);
    return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
  }

  /** The UTF-8 length of a string, without encoding it. */
  function utf8Length(text) {
    let bytes = text.length;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c < 0x80) continue;
      if (c < 0x800) bytes += 1;
      else if (c >= 0xd800 && c <= 0xdbff) {
        bytes += 2;
        i += 1;
      } else bytes += 2;
    }
    return bytes;
  }

  /**
   * Whether Chrome renders `el` itself, and whether it renders what it holds:
   * an element not rendered, as under display: none or a closed <details>,
   * holds nothing rendered; one under visibility: hidden can hold what is
   * made visible again. [self, inside].
   */
  function shown(el) {
    try {
      if (checkVisibility.call(el, { visibilityProperty: true })) return [true, true];
      if (checkVisibility.call(el)) return [false, true];
      // No box of its own, as a slot or an element of display: contents,
      // whose children are rendered in its place.
      return [false, el.localName === 'slot' || getComputedStyle(el).display === 'contents'];
    } catch {
      return [true, true];
    }
  }

  /** Whether `el` says to keep it and what it holds from people and readers alike: aria-hidden, inert, a hidden input. */
  function hiddenByAttribute(el) {
    if (attr(el, 'aria-hidden') === 'true' || has(el, 'inert')) return true;
    return el.localName === 'input' && String(attr(el, 'type') ?? '').toLowerCase() === 'hidden';
  }

  /** Whether a custom element is form-associated: only such an element can be :enabled or :disabled. */
  function formAssociated(el) {
    if (!el.localName.includes('-')) return false;
    try {
      return matches.call(el, ':enabled, :disabled');
    } catch {
      return false;
    }
  }

  /** An <a> that goes nowhere but runs a script: `#` or `javascript:`. */
  function scriptLink(el) {
    if (el.localName !== 'a' || !has(el, 'href')) return false;
    const href = String(attr(el, 'href') ?? '').trim();
    return href === '#' || /^javascript:/i.test(href);
  }

  /**
   * What an element holds that an outline keeps for itself: controls,
   * headings, landmarks, forms, lists, tables, dialogs, frames, and
   * anything with a role or a handler of its own.
   */
  const STRUCTURE = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary', 'details', '[role]', '[onclick]', '[tabindex]',
    '[contenteditable]', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'main', 'nav', 'header', 'footer', 'aside', 'section', 'form', 'fieldset',
    'table', 'ul', 'ol', 'dl', 'dialog', 'iframe', 'frame',
  ].join(',');
  const querySelector = Element.prototype.querySelector;

  /**
   * Whether an element with an onclick attribute is a clickable element of
   * its own, an implicit button: one that holds no structure, as a <span>
   * or a card of text and images. One around headings, controls or
   * landmarks, as a <body onclick> or an app's root that closes its menus
   * is, is no button, and what it holds is outlined as it is.
   */
  function clickable(el) {
    try {
      return querySelector.call(el, STRUCTURE) === null;
    } catch {
      return true;
    }
  }

  /**
   * The role `el` is outlined with, and whether it is implicit, a clickable
   * element that is no control: an <a> to `#` or `javascript:`, or an
   * element with an onclick attribute, no role of a control and no
   * structure inside (see clickable()). A form is always one, named or
   * not: its method and action are what it sends.
   */
  function roleFor(el) {
    if (scriptLink(el)) return ['button', true];
    const role = D.roleOf(el);
    if (role && (CONTROLS.has(role) || CONTAINERS.has(role) || LANDMARKS.has(role) || LIVE.has(role) || DIALOGS.has(role))) return [role, false];
    if (role === 'heading' || role === 'form' || role === 'row' || role === 'listitem' || role === 'group') return [role, false];
    if (el.localName === 'iframe' || el.localName === 'frame') return ['iframe', false];
    if (formAssociated(el)) return [role ?? 'textbox', false];
    const live = String(attr(el, 'aria-live') ?? '').toLowerCase();
    if (live === 'polite' || live === 'assertive') return ['status', false];
    if (has(el, 'onclick') && !role && clickable(el)) return ['button', true];
    return [role, false];
  }

  /** Whether an element of `role` is kept as a node of its own, as roleFor() gives it. */
  function keptRole(role) {
    return Boolean(role) && (CONTROLS.has(role) || CONTAINERS.has(role) || LANDMARKS.has(role) || LIVE.has(role) || DIALOGS.has(role) || ['heading', 'form', 'row', 'listitem', 'group', 'iframe'].includes(role));
  }

  /**
   * Whether a row of a table is a header row: in its <thead>, or all of
   * header cells. A body row that begins with a row header (<th
   * scope="row">) is not one, and counts toward the rows a table keeps.
   */
  function headerRow(row) {
    if (row.parentElement?.localName === 'thead') return true;
    let header = false;
    for (const cell of row.children) {
      if (cell.localName === 'td') return false;
      if (cell.localName === 'th') header = true;
    }
    return header;
  }

  /** A table's name: its label, else its caption. */
  function tableName(el, ignore) {
    const [name] = D.nameOf(el, 'table', ignore, SHOWN);
    if (name) return name;
    const caption = [...el.children].find((child) => child.localName === 'caption');
    return caption ? D.textOf(caption, 160, ignore, SHOWN) : '';
  }

  /**
   * Whether the choices of a custom listbox are credentials, by what it, or
   * the combobox it belongs to, is called: its options are then named by
   * their role only, as their text is the choice.
   */
  function maskedChoices(listbox) {
    const option = listbox.querySelector?.('[role=option]');
    const chooser = (option && D.chooserOf(option)) || listbox;
    return Boolean(D.choiceReason(chooser));
  }

  /** A heading's level: aria-level, else the number of its <hN>, else 2, as for role=heading alone. */
  function levelOf(el) {
    const aria = Number.parseInt(attr(el, 'aria-level') ?? '', 10);
    if (Number.isInteger(aria) && aria >= 1 && aria <= 9) return aria;
    const m = /^h([1-6])$/.exec(el.localName);
    return m ? Number(m[1]) : 2;
  }

  /** A URL as a node names it, masked: its path, query and fragment when it is of the frame's origin, else whole; clipped. */
  function shortUrl(url, origin, maskUrl, max) {
    if (typeof url !== 'string' || !url) return undefined;
    let text = url;
    try {
      text = maskUrl ? maskUrl(url) : url;
      const parsed = new URL(text);
      if (parsed.origin === origin && origin !== 'null') text = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      // Not a URL: as it was written.
    }
    return clean(text, max) || undefined;
  }

  /** The text of an element whose text is a value (an editable region, a custom textbox or combobox), at most `max`, but what is never described. */
  function valueText(host, max, ignored) {
    let out = '';
    const doc = host.ownerDocument;
    const walker = doc.createTreeWalker(host, 5 /* SHOW_ELEMENT | SHOW_TEXT */, {
      acceptNode: (node) => (node.nodeType === ELEMENT && ignored(node) ? 2 /* FILTER_REJECT */ : 1),
    });
    let seen = 0;
    for (let node = walker.nextNode(); node && out.length <= max * 2 && seen < 2000; node = walker.nextNode(), seen++) {
      if (node.nodeType === TEXT) out += node.data;
      else if (node.localName === 'br' || /^(?:div|p|li|tr|h[1-6]|blockquote|pre)$/.test(node.localName)) out += ' ';
    }
    return clean(out, max);
  }

  /** Whether one of `children` is text with a word in it. */
  function hasWords(children) {
    for (const child of children) if (child.nodeType === TEXT && /\S/.test(child.data)) return true;
    return false;
  }

  /** The names of a select's chosen options, joined. */
  function chosen(select, max) {
    const out = [];
    try {
      for (const option of select.selectedOptions) {
        if (out.length >= 10) break;
        out.push(clean(option.label ?? option.text ?? '', 80));
      }
    } catch {
      // A select the page took apart meanwhile.
    }
    return clean(out.join(', '), max);
  }

  /**
   * Take an outline of `doc`, the agent's document by default.
   *
   * `ignore` is ignoreSelectors()'s list (page/describe.js); `maskUrl`
   * masks a URL (mask.js), or is null with Mask credentials off, as is
   * `mask` false then; `limits` replaces LIMITS for a test; `clock` gives
   * the milliseconds the time budget counts.
   *
   * Returns { title, url, viewport, nodes, total, walked, truncated, ms }:
   * `nodes` in document order, `total` the elements of the document (its
   * own and those of the shadow roots walked into), `walked` those looked
   * at, `truncated` 'elements', 'nodes', 'bytes' or 'time' when a budget
   * was reached and the walk stopped there, else absent, and `ms` how long
   * it took.
   */
  function outline({ doc = root.document, ignore = [], maskUrl = null, mask = true, limits = LIMITS, clock = () => performance.now() } = {}) {
    const started = clock();
    const view = doc.defaultView ?? root;
    let origin = 'null';
    try {
      origin = new URL(doc.URL).origin;
    } catch {
      origin = 'null';
    }
    const nodes = [];
    let bytes = 0;
    let walked = 0;
    let skipped = 0;
    let shadowed = 0;
    let truncated;

    // The elements the ignore list names in the document, found once; in a
    // shadow root, each element is tested on its own.
    const listed = new Set();
    if (ignore.length) {
      for (const selector of ignore) {
        try {
          for (const el of doc.querySelectorAll(selector)) listed.add(el);
        } catch {
          // ignoreSelectors() keeps those the page parses.
        }
      }
    }
    const ignored = (el) => listed.has(el) || (ignore.length > 0 && el.getRootNode() !== doc && D.matchesAny(el, ignore));

    /** Keep `node`, unless a budget says no more: false then. */
    const keep = (node) => {
      if (nodes.length >= limits.nodes) {
        truncated = 'nodes';
        return false;
      }
      const size = utf8Length(JSON.stringify(node)) + 1;
      if (bytes + size > limits.bytes) {
        truncated = 'bytes';
        return false;
      }
      bytes += size;
      nodes.push(node);
      return true;
    };

    /** The box of a control, in CSS pixels in the frame's viewport. */
    const boxOf = (el) => {
      const box = rectOf.call(el);
      return [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)];
    };

    /** What a field holds, under the masking policy, or undefined for none. */
    const valueOf = (el, role) => {
      const field = D.fieldOf(el);
      let value;
      let reason = null;
      if (field?.kind === 'file') {
        const names = [];
        try {
          for (const file of el.files ?? []) if (names.length < 20) names.push(String(file.name ?? ''));
        } catch {
          // No files to read.
        }
        return names.length ? clean(names.join(', '), limits.value) : undefined;
      }
      if (field?.kind === 'choice') {
        const type = el.localName === 'input' ? el.type : '';
        if (type === 'checkbox' || type === 'radio') return undefined;
        value = el.localName === 'select' ? chosen(el, limits.value * 2) : String(el.value ?? '');
        reason = mask ? D.fieldReason(el) : null;
      } else if (field?.kind === 'text') {
        value = String(el.value ?? '');
        if (mask) {
          const boxes = D.compositeOf(el);
          reason = boxes
            ? D.compositeReason(boxes, boxes.map((box) => String(box.value ?? '')).join(''))
            : (D.fieldReason(el) ?? D.valueReason(el, value) ?? (value.length > limits.value ? D.valueReason(el, value.slice(0, limits.value)) : null) ?? (D.cardStartIn(el, value) ? 'card' : null));
        }
      } else if (field?.kind === 'editable' || (VALUE_ROLES.has(role) && VALUE_ROLES.has(String(attr(el, 'role') ?? '').trim().toLowerCase()))) {
        value = valueText(el, limits.value * 2, ignored);
        if (mask) reason = (role === 'combobox' ? D.choiceReason(el) : D.fieldReason(el)) ?? D.valueReason(el, value);
      } else if (role === 'slider' || role === 'spinbutton' || role === 'progressbar' || role === 'meter' || role === 'scrollbar') {
        const text = attr(el, 'aria-valuetext') ?? attr(el, 'aria-valuenow') ?? (el.localName === 'progress' || el.localName === 'meter' ? String(el.value ?? '') : null);
        value = text === null ? undefined : String(text);
      }
      if (value === undefined) return undefined;
      if (reason) return { masked: reason };
      return clean(value, limits.value);
    };

    /** The node a control is: its role, name, field, type, value, states, message, link and box. */
    const control = (el, role, d, implicit, ctx) => {
      const node = { d, role };
      const [name] = D.nameOf(el, role, ignore, SHOWN);
      // An option of a listbox whose choices are credentials is named by its role only.
      if (name && !(role === 'option' && ctx.masked)) node.name = name;
      const field = attr(el, 'name');
      if (field && el.localName !== 'a') node.field = clean(field, 160);
      if (el.localName === 'input') {
        const type = String(el.type ?? '').toLowerCase();
        if (type && !PLAIN_TYPES.has(type)) node.type = type;
      } else if (el.localName === 'button') {
        node.type = String(el.type ?? 'submit').toLowerCase();
      }
      const value = valueOf(el, role);
      if (value !== undefined) node.value = value;
      const states = D.statesOf(el);
      let invalid = states.includes('invalid');
      if (!invalid) {
        try {
          invalid = matches.call(el, ':user-invalid');
        } catch {
          invalid = false;
        }
        if (invalid) states.push('invalid');
      }
      if (states.length) node.state = states;
      if (invalid) {
        let message = '';
        try {
          message = String(el.validationMessage ?? '');
        } catch {
          message = '';
        }
        const ids = attr(el, 'aria-errormessage');
        if (!message && ids) {
          const target = el.getRootNode().getElementById?.(ids.trim().split(/\s+/)[0]);
          if (target && !ignored(target)) message = D.textOf(target, limits.message, ignore, SHOWN);
        }
        if (clean(message, limits.message)) node.message = clean(message, limits.message);
      }
      if (role === 'link' && el.localName === 'a' && !implicit) {
        const href = shortUrl(el.href, origin, maskUrl, limits.href);
        if (href) node.href = href;
      }
      if (implicit) node.implicit = true;
      node.rect = boxOf(el);
      return node;
    };

    // The walk: a stack of frames, each the children of an element still to
    // be looked at, with the depth their nodes are at and what holds them:
    // `text` inside main, a form, a dialog or a live region, where text is
    // kept; `taken` inside an element whose text is said already; `table`
    // the rows of the table they are in; `masked` inside a listbox whose
    // choices are credentials.
    const stack = [];
    const push = (children, d, ctx, after = null) => stack.push({ children, i: 0, d, ctx, after, roles: null, more: null, run: null });
    const top = doc.body ?? doc.documentElement;
    if (top) push(top === doc.body ? [doc.body] : D.flatChildren(top), 0, { text: false, taken: false, table: null, masked: false });

    walk: while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.i >= frame.children.length) {
        stack.pop();
        // Siblings of one role past the limit, as the items of a long list.
        if (frame.more) for (const [role, more] of frame.more) if (!keep({ d: frame.d, role, more })) break walk;
        frame.after?.();
        if (truncated) break;
        continue;
      }
      const el = frame.children[frame.i++];
      if (!el || el.nodeType !== ELEMENT) continue;
      const { ctx, d } = frame;
      // One more of a run already past its limit, by its element and role
      // attribute: counted at once, as the next card of a list is.
      const said = attr(el, 'role');
      if (frame.run && frame.run.tag === el.localName && frame.run.said === said) {
        frame.run.add();
        if (++skipped % 1024 === 0 && clock() - started > limits.ms) {
          truncated = 'time';
          break;
        }
        continue;
      }
      const [role, implicit] = roleFor(el);
      // Past the first siblings of one role, and the first rows of a table,
      // the rest are counted, not walked: a list of 20,000 items costs no
      // more than one of 50 but for the count.
      const header = role === 'row' && ctx.table ? headerRow(el) : false;
      const counted = role === 'row' && ctx.table ? !header && ctx.table.rows >= limits.rows : keptRole(role) && (frame.roles?.get(role) ?? 0) >= limits.siblings;
      if (counted) {
        const table = role === 'row' ? ctx.table : null;
        const add = table
          ? () => (table.more += 1)
          : () => {
              frame.more ??= new Map();
              frame.more.set(role, (frame.more.get(role) ?? 0) + 1);
            };
        add();
        // The next ones like it are counted without a look at their role:
        // those whose role is all in their role attribute, or in their
        // element, as an <li>'s or a <tr>'s, and not in what else they say,
        // as an <a>'s, an <input>'s or a custom element's.
        const plainRole = (said !== null || RUN_TAGS.has(el.localName)) && !el.localName.includes('-') && el.localName !== 'a' && el.localName !== 'input' && !has(el, 'onclick');
        if (plainRole) frame.run = { tag: el.localName, said, add };
        if (++skipped % 1024 === 0 && clock() - started > limits.ms) {
          truncated = 'time';
          break;
        }
        continue;
      }
      walked += 1;
      if (el.getRootNode() !== doc) shadowed += 1;
      if (walked > limits.elements) {
        truncated = 'elements';
        break;
      }
      if (walked % 32 === 0 && clock() - started > limits.ms) {
        truncated = 'time';
        break;
      }
      const tag = el.localName;
      if (SKIP.has(tag) || hiddenByAttribute(el)) continue;
      if (ignored(el)) {
        if (shown(el)[1] && !keep({ d, ignored: true })) break;
        continue;
      }
      const [self, inside] = shown(el);
      if (!inside) continue;
      // The siblings of one role kept so far, and a table's rows: only those shown count.
      if (self && keptRole(role) && role !== 'row') {
        frame.roles ??= new Map();
        frame.roles.set(role, (frame.roles.get(role) ?? 0) + 1);
      }
      if (self && role === 'row' && ctx.table && !header) ctx.table.rows += 1;
      const children = tag === 'iframe' || tag === 'frame' || tag === 'select' || tag === 'textarea' || tag === 'input' ? [] : D.flatChildren(el);
      let node = null;
      let next = ctx;
      if (self && role) {
        if (CONTROLS.has(role) || implicit) {
          node = control(el, role, d, implicit, ctx);
          // What is inside a control is its name, or its value.
          next = { ...ctx, taken: true };
        } else if (role === 'iframe') {
          node = { d, role };
          const title = clean(attr(el, 'title') ?? attr(el, 'aria-label') ?? '', 160);
          if (title) node.name = title;
          const src = has(el, 'srcdoc') ? 'about:srcdoc' : el.src;
          const url = shortUrl(src || 'about:blank', '', maskUrl, limits.frame);
          if (url) node.frame = url;
          node.rect = boxOf(el);
        } else if (role === 'heading') {
          node = { d, role };
          const [name] = D.nameOf(el, role, ignore, SHOWN);
          if (name) node.name = name;
          node.level = levelOf(el);
          next = { ...ctx, taken: true };
        } else if (role === 'form') {
          node = { d, role };
          const name = D.formName(el, ignore, SHOWN);
          if (name) node.name = name;
          let method = String(attr(el, 'method') || 'get').toUpperCase();
          if (!['GET', 'POST', 'DIALOG'].includes(method)) method = 'GET';
          node.method = method;
          if (method !== 'DIALOG') {
            const action = shortUrl(D.formAction(el), origin, maskUrl, limits.href);
            if (action) node.action = action;
          }
          next = { ...ctx, text: true };
        } else if (role === 'group') {
          // A fieldset by its legend, a group by its label: kept only named.
          let name = D.nameOf(el, role, ignore, SHOWN)[0];
          if (!name && tag === 'fieldset') {
            const legend = [...el.children].find((child) => child.localName === 'legend');
            if (legend && !ignored(legend)) name = D.textOf(legend, 160, ignore, SHOWN);
          }
          if (name) node = { d, role, name };
        } else if (LANDMARKS.has(role) || DIALOGS.has(role) || CONTAINERS.has(role)) {
          node = { d, role };
          const name = role === 'table' ? tableName(el, ignore) : D.nameOf(el, role, ignore, SHOWN)[0];
          if (name) node.name = name;
          if (role === 'main' || DIALOGS.has(role)) next = { ...ctx, text: true };
          if (role === 'table' || role === 'grid' || role === 'treegrid') next = { ...next, table: { rows: 0, more: 0 } };
          if (role === 'listbox') next = { ...next, masked: mask && maskedChoices(el) };
        } else if (LIVE.has(role)) {
          // A live region with nothing to say is left out; what it holds is not.
          const [name] = D.nameOf(el, role, ignore, SHOWN);
          const text = D.textOf(el, limits.text, ignore, SHOWN);
          if (name || text) {
            node = { d, role };
            if (name) node.name = name;
            if (text && text !== name) node.text = text;
            next = { ...ctx, text: true, taken: true };
          }
        } else if (role === 'row') {
          node = { d, role };
          const text = D.textOf(el, limits.text, ignore, SHOWN);
          if (text) node.name = text;
          next = { ...ctx, taken: true };
        } else if (role === 'listitem') {
          node = { d, role };
          // An item's words, where text is kept, as an element's of its own.
          if (ctx.text && !ctx.taken && hasWords(children)) {
            const text = D.textOf(el, limits.text, ignore, SHOWN);
            if (text) node.text = text;
            next = { ...ctx, taken: true };
          }
        }
      }
      if (!node && self && ctx.text && !ctx.taken && !NAMING.has(tag) && !D.inEditable(el)) {
        // Text inside main, a form, a dialog or a live region: an element
        // with words of its own says all it holds, once.
        if (hasWords(children)) {
          const text = D.textOf(el, limits.text, ignore, SHOWN);
          if (text) {
            if (!keep({ d, text })) break;
            next = { ...ctx, taken: true };
          }
        }
      }
      if (node) {
        if (!keep(node)) break;
        if (NAMED_BY_CONTENT.has(node.role) || node.implicit) next = { ...next, taken: true };
      }
      if (!children.length) continue;
      const depth = node ? d + 1 : d;
      const table = next.table && next.table !== ctx.table ? next.table : null;
      push(children, depth, next, table ? () => table.more && keep({ d: depth, role: 'row', more: table.more }) : null);
    }

    const viewport = {
      w: Math.round(view.innerWidth ?? 0),
      h: Math.round(view.innerHeight ?? 0),
      dpr: Number(view.devicePixelRatio) || 1,
      x: Math.round(view.scrollX ?? 0),
      y: Math.round(view.scrollY ?? 0),
    };
    let total = walked;
    try {
      total = doc.getElementsByTagName('*').length + shadowed;
    } catch {
      total = walked;
    }
    return {
      title: clean(doc.title ?? '', 300) || undefined,
      url: doc.URL,
      viewport,
      nodes,
      total,
      walked,
      ...(truncated ? { truncated } : {}),
      ms: Math.round((clock() - started) * 10) / 10,
    };
  }

  root.netcaptureOutline = Object.freeze({ LIMITS, outline });
})(globalThis);
