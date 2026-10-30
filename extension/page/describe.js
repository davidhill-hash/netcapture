// Target descriptors: what the element a person clicked, pressed a key in,
// submitted or scrolled is, in words a reader can follow, as an `action`
// event's detail.target (docs/events.md). Part of the page agent: a classic
// script run in the extension's isolated world, before page/outline.js,
// which outlines a frame with its roles, names, states and credential
// rules, and page/agent.js, which it shares the world with. It defines
// globalThis.netcaptureDescribe and nothing else, and reads the page
// without changing it.
//
// A descriptor is computed synchronously, inside the agent's event listener,
// so its cost is bounded: the walk up to an interactive ancestor stops after
// LEVELS elements, a text read after TEXT_NODES nodes or NAME_CHARS
// characters, and the descriptor is at most DESCRIPTOR_BYTES of JSON. It has
// no CSS selector: a selector worth replaying is expensive to build, and is
// built from the descriptor when an export needs one.
//
// A descriptor never holds what a person typed: the name of a text field
// comes from its label, never its value, the text of an editable region is
// never read for one, and a field's value is not part of it. Values are the
// agent's, which records them, and what masks them is here: fieldReason()
// classifies a field by what it is, valueReason() by the value typed into
// it, and compositeOf() and compositeReason() take split boxes, as of a
// one-time code, as one field. Shadow DOM is read as the page renders it,
// the flat tree: open roots, closed ones through chrome.dom, and slots
// through what is assigned to them.

(function (root) {
  'use strict';

  /** How far up the walk to an interactive ancestor goes, from the element the event names. */
  const LEVELS = 12;
  /** The longest name, label or placeholder kept, in characters. */
  const NAME_CHARS = 160;
  /** The longest name of a context entry, such as a table row's text. */
  const CONTEXT_CHARS = 80;
  /** At most this many ancestors are named in `context`, the nearest ones. */
  const CONTEXT_MAX = 4;
  /** How far up `context` looks. */
  const CONTEXT_LEVELS = 40;
  /** The most nodes one read of an element's text visits. */
  const TEXT_NODES = 400;
  /** The largest descriptor, in UTF-8 bytes of its JSON. */
  const DESCRIPTOR_BYTES = 1536;

  const ELEMENT = 1;
  const TEXT = 3;
  const DOCUMENT = 9;
  const FRAGMENT = 11;

  // The DOM's own methods, called on the element: a form's named fields
  // shadow its properties and methods (an input named "action" is
  // form.action), and so would let a page say anything here.
  const getAttribute = Element.prototype.getAttribute;
  const hasAttribute = Element.prototype.hasAttribute;
  const closest = Element.prototype.closest;
  const matches = Element.prototype.matches;
  const querySelector = Element.prototype.querySelector;
  const getRootNode = Node.prototype.getRootNode;
  const rectOf = Element.prototype.getBoundingClientRect;
  const checkVisibility = Element.prototype.checkVisibility;
  const attr = (el, name) => getAttribute.call(el, name);
  const has = (el, name) => hasAttribute.call(el, name);

  const utf8 = new TextEncoder();
  const bytesOf = (value) => utf8.encode(JSON.stringify(value)).length;

  /** `text` with its runs of white space made one space, trimmed, and cut to `max` characters, never inside a surrogate pair. */
  function clean(text, max = NAME_CHARS) {
    const flat = String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (flat.length <= max) return flat;
    const cut = flat.slice(0, max);
    return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
  }

  // --- the flat tree ------------------------------------------------------------

  /**
   * An element's shadow root: an open one as the page sees it, a closed one
   * through chrome.dom, which only an extension can call. Closed roots are
   * looked for on custom elements, which are where pages put them, to keep
   * the call off every element of a text read.
   */
  function shadowOf(el) {
    if (el.shadowRoot) return el.shadowRoot;
    if (!el.localName.includes('-')) return null;
    try {
      return root.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? null;
    } catch {
      return null;
    }
  }

  /** The children of `node` as the page renders them: a host's shadow tree, a slot's assigned nodes. */
  function flatChildren(node) {
    if (node.nodeType === ELEMENT) {
      const shadow = shadowOf(node);
      if (shadow) return shadow.childNodes;
      if (node.localName === 'slot') return node.assignedNodes({ flatten: true });
    }
    return node.childNodes;
  }

  /** The parent of `node` in the flat tree: its slot, or its parent, or a shadow root's host. */
  function flatParent(node) {
    if (node.assignedSlot) return node.assignedSlot;
    const parent = node.parentNode;
    if (!parent) return null;
    if (parent.nodeType === FRAGMENT) return parent.host ?? null;
    return parent.nodeType === ELEMENT ? parent : null;
  }

  // --- roles ----------------------------------------------------------------------

  const BUTTON_INPUTS = new Set(['button', 'submit', 'reset', 'image']);
  const TEXT_INPUTS = new Set(['', 'text', 'email', 'tel', 'url', 'password']);
  const LANDMARK_SCOPES = 'article, aside, main, nav, section';

  /** The role an element has without a role attribute, from a small table. */
  function implicitRole(el) {
    const tag = el.localName;
    switch (tag) {
      case 'a':
      case 'area':
        return has(el, 'href') ? 'link' : null;
      case 'button':
        return 'button';
      case 'input': {
        const type = String(attr(el, 'type') ?? '').toLowerCase();
        if (BUTTON_INPUTS.has(type)) return 'button';
        if (type === 'checkbox' || type === 'radio') return type;
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        if (type === 'hidden') return null;
        return TEXT_INPUTS.has(type) ? 'textbox' : null;
      }
      case 'select':
        return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      case 'textarea':
        return 'textbox';
      case 'option':
        return 'option';
      case 'img':
        return attr(el, 'alt') === '' ? 'presentation' : 'img';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'aside':
        return 'complementary';
      case 'form':
        return 'form';
      case 'search':
        return 'search';
      case 'header':
        return closest.call(el, LANDMARK_SCOPES) ? null : 'banner';
      case 'footer':
        return closest.call(el, LANDMARK_SCOPES) ? null : 'contentinfo';
      case 'section':
        return has(el, 'aria-label') || has(el, 'aria-labelledby') ? 'region' : null;
      case 'table':
        return 'table';
      case 'tr':
        return 'row';
      case 'td':
        return 'cell';
      case 'th':
        return attr(el, 'scope') === 'row' ? 'rowheader' : 'columnheader';
      case 'ul':
      case 'ol':
      case 'menu':
        return 'list';
      case 'li':
        return 'listitem';
      case 'dialog':
        return 'dialog';
      case 'details':
      case 'fieldset':
        return 'group';
      case 'summary':
        return 'button';
      case 'progress':
        return 'progressbar';
      case 'meter':
        return 'meter';
      default:
        return el.isContentEditable && isEditingHost(el) ? 'textbox' : null;
    }
  }

  /** An element's role: the first word of its role attribute, or its implicit one. */
  function roleOf(el) {
    const explicit = String(attr(el, 'role') ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)[0];
    if (explicit && /^[a-z]{2,40}$/.test(explicit)) return explicit;
    return implicitRole(el);
  }

  /** Whether `el` is where an editable region begins, rather than inside one. */
  function isEditingHost(el) {
    const value = String(attr(el, 'contenteditable') ?? '').toLowerCase();
    return value === '' ? has(el, 'contenteditable') : value === 'true' || value === 'plaintext-only';
  }

  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
    'treeitem', 'combobox', 'listbox', 'slider', 'spinbutton', 'textbox', 'searchbox', 'gridcell',
  ]);

  /** Whether a person acts on `el` itself: a control, a link, a widget role, a focusable or clickable element. */
  function isInteractive(el) {
    switch (el.localName) {
      case 'a':
      case 'area':
        return has(el, 'href');
      case 'button':
      case 'select':
      case 'textarea':
      case 'summary':
      case 'option':
      case 'label':
        return true;
      case 'input':
        return String(attr(el, 'type') ?? '').toLowerCase() !== 'hidden';
      default:
        break;
    }
    const role = String(attr(el, 'role') ?? '').trim().toLowerCase().split(/\s+/)[0];
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable && isEditingHost(el)) return true;
    if (has(el, 'onclick')) return true;
    return has(el, 'tabindex') && el.tabIndex >= 0;
  }

  /** The nearest interactive element from `el` up, at most LEVELS up in the flat tree; `el` itself when there is none. */
  function interactiveFrom(el) {
    let node = el;
    for (let i = 0; node && i <= LEVELS; i++, node = flatParent(node)) if (isInteractive(node)) return node;
    return el;
  }

  // --- names ------------------------------------------------------------------------

  /** Roles whose name comes from their content, as an accessible name does. Elements with no role do too. */
  const NAME_FROM_CONTENT = new Set([
    'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'treeitem', 'cell', 'gridcell',
    'columnheader', 'rowheader', 'heading', 'checkbox', 'radio', 'switch', 'tooltip', 'row', 'listitem', 'presentation',
    'none', 'generic', 'paragraph', 'term', 'label', 'legend', 'caption', 'figcaption', 'note', 'status', 'strong', 'emphasis',
  ]);
  /** Elements a text read skips: what is not text a person reads, and what holds what was typed. */
  const SKIP_TEXT = new Set(['script', 'style', 'template', 'noscript', 'textarea', 'select', 'iframe', 'object', 'embed', 'svg', 'canvas', 'video', 'audio', 'head', 'title']);
  /** Roles whose text is what a person typed or chose, as a custom field or picker shows it. */
  const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
  /** Elements that break a line, whose text a read keeps apart from their neighbours'. */
  const BLOCKS = new Set([
    'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption',
    'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
    'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul', 'label', 'legend', 'caption', 'option',
  ]);

  /**
   * The text of `node` as a person reads it, at most NAME_CHARS characters:
   * its text and that of its flat-tree descendants, with images by their
   * alt text and an element with an aria-label by that label. It skips what
   * is hidden by attribute, editable regions, the values of form fields,
   * apart from a button's, and the text of elements whose role says it is a
   * value (a custom textbox, combobox, searchbox or spinbutton). Nothing at
   * all is read of a node inside an editable region.
   */
  function textOf(node, max = NAME_CHARS, ignore = [], { shown = false } = {}) {
    // A read that begins inside an editable region, at a list item of an
    // editor or a part of it that is not editable itself, reads nothing,
    // and so does one that begins inside an element never described.
    if (!node || inEditable(node)) return '';
    if (ignore.length && ignoredBy(node.nodeType === ELEMENT ? node : flatParent(node), ignore)) return '';
    // With `shown`, as an outline reads, only what Chrome renders of what is
    // inside: a read that begins at an element hidden itself, as a label
    // aria-labelledby names can be, reads it all, as a reader of the page does.
    const out = { text: '', nodes: 0, max: max * 2, ignore, shown: shown && (node.nodeType !== ELEMENT || rendered(node, true) === true) };
    readText(node, out, true);
    return clean(out.text, max);
  }

  /**
   * Whether Chrome renders an element's own text: true, false for one under
   * visibility: hidden, which can hold what is made visible again, `parent`
   * for one with no box of its own (a slot, display: contents), whose
   * children are rendered in its place, and null for one not rendered at
   * all, nor anything inside it (display: none, a closed <details>).
   */
  function rendered(el, parent) {
    try {
      if (checkVisibility.call(el, { visibilityProperty: true })) return true;
      if (checkVisibility.call(el)) return false;
      return el.localName === 'slot' || getComputedStyle(el).display === 'contents' ? parent : null;
    } catch {
      return parent;
    }
  }

  /**
   * Whether `node` is in an editable region: editable itself, or held by
   * one, as a contenteditable=false mention chip in an editor is. Editing
   * follows the flat tree, as styles do, so the walk does too.
   */
  function inEditable(node) {
    for (let el = node.nodeType === ELEMENT ? node : flatParent(node); el; el = flatParent(el)) if (el.isContentEditable) return true;
    return false;
  }

  /** Whether an element's text is what a person typed or chose: an editable region, a text field or select, a custom field or picker by its role. */
  function holdsValue(el) {
    if (el.isContentEditable || el.localName === 'textarea' || el.localName === 'select') return true;
    const role = String(attr(el, 'role') ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)[0];
    return VALUE_ROLES.has(role);
  }

  /**
   * Read `node`'s text into `out`; `own` says whether the text of the
   * element it is in is rendered, for a read with `out.shown`, which leaves
   * out what CSS hides.
   */
  function readText(node, out, first, own = true) {
    if (out.text.length >= out.max || ++out.nodes > TEXT_NODES) return;
    if (node.nodeType === TEXT) {
      if (own) out.text += node.data;
      return;
    }
    // Never what was typed or chosen, the element the read began at included.
    if (node.nodeType === ELEMENT && holdsValue(node)) return;
    // Nor the text of an element never described, which would otherwise
    // be its row's or its list item's.
    if (node.nodeType === ELEMENT && !first && matchesAny(node, out.ignore)) return;
    if (node.nodeType === ELEMENT && !first) {
      const tag = node.localName;
      if (SKIP_TEXT.has(tag) || has(node, 'hidden') || attr(node, 'aria-hidden') === 'true') return;
      if (out.shown) {
        const shown = rendered(node, own);
        if (shown === null) return;
        own = shown;
      }
      // What a hidden element says of itself, its alt text, value or label, is hidden with it.
      if (!own && (tag === 'input' || tag === 'img' || tag === 'area')) return;
      if (tag === 'input') {
        const type = String(attr(node, 'type') ?? '').toLowerCase();
        if (type === 'image') out.text += ` ${attr(node, 'alt') ?? ''} `;
        else if (BUTTON_INPUTS.has(type)) out.text += ` ${node.value ?? ''} `;
        return;
      }
      if (tag === 'img' || tag === 'area') {
        out.text += ` ${attr(node, 'alt') ?? ''} `;
        return;
      }
      const label = own ? attr(node, 'aria-label') : null;
      if (label && label.trim()) {
        out.text += ` ${label} `;
        return;
      }
    } else if (node.nodeType !== ELEMENT && node.nodeType !== FRAGMENT && node.nodeType !== DOCUMENT) {
      return;
    }
    const block = node.nodeType === ELEMENT && BLOCKS.has(node.localName);
    if (block) out.text += ' ';
    for (const child of flatChildren(node)) {
      readText(child, out, false, own);
      if (out.text.length >= out.max || out.nodes > TEXT_NODES) break;
    }
    if (block) out.text += ' ';
  }

  /** The text of the elements an aria-labelledby names, in its tree, but those never described. `opts` as textOf() takes them. */
  function labelledBy(el, ids, ignore = [], opts = {}) {
    const scope = getRootNode.call(el);
    const parts = [];
    for (const id of String(ids).trim().split(/\s+/).slice(0, 8)) {
      const target = scope.getElementById?.(id) ?? el.ownerDocument.getElementById(id);
      if (!target || ignoredBy(target, ignore)) continue;
      const label = attr(target, 'aria-label');
      parts.push(label && label.trim() ? label : textOf(target, NAME_CHARS, ignore, opts));
    }
    return clean(parts.join(' '));
  }

  const LABELABLE = new Set(['input', 'select', 'textarea', 'button', 'meter', 'output', 'progress']);

  /**
   * The text of the <label> elements of a form field, without the field's
   * own. `opts` as textOf() takes them, and `labelsOf` in place of the
   * field's own labels, which walk its whole tree whenever the DOM has
   * changed, for a caller that reads many fields at once.
   */
  function labelOf(el, ignore = [], opts = {}) {
    if (!LABELABLE.has(el.localName)) return '';
    let labels;
    try {
      labels = opts.labelsOf ? opts.labelsOf(el) : el.labels;
    } catch {
      return '';
    }
    if (!labels || !labels.length) return '';
    return clean([...labels].slice(0, 4).map((label) => textOf(label, NAME_CHARS, ignore, opts)).join(' '));
  }

  /** Whether a field holds what a person types, whose value is therefore never a name. */
  function typedInto(el) {
    const tag = el.localName;
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') return !BUTTON_INPUTS.has(String(attr(el, 'type') ?? '').toLowerCase());
    return el.isContentEditable;
  }

  /**
   * An element's approximate accessible name, and where it came from:
   * aria-labelledby, aria-label, its label, its content (for roles named by
   * it, and never for a field or an editable region), a button's value, alt
   * text, its placeholder, its title. [name, nameFrom], or [] for none.
   * `opts` as textOf() takes them: with `shown`, what CSS hides of the text
   * it reads is left out.
   */
  function nameOf(el, role, ignore = [], opts = {}) {
    const ids = attr(el, 'aria-labelledby');
    if (ids) {
      const text = labelledBy(el, ids, ignore, opts);
      if (text) return [text, 'labelledby'];
    }
    const label = attr(el, 'aria-label');
    if (label && label.trim()) return [clean(label), 'aria-label'];
    const own = labelOf(el, ignore, opts);
    if (own) return [own, 'label'];
    if (!typedInto(el) && (role === null || NAME_FROM_CONTENT.has(role))) {
      const text = textOf(el, NAME_CHARS, ignore, opts);
      if (text) return [text, 'contents'];
    }
    if (el.localName === 'input' && BUTTON_INPUTS.has(String(attr(el, 'type') ?? '').toLowerCase())) {
      const value = clean(attr(el, 'value'));
      if (value) return [value, 'value'];
    }
    const alt = attr(el, 'alt');
    if (alt && alt.trim()) return [clean(alt), 'alt'];
    const placeholder = attr(el, 'placeholder');
    if (placeholder && placeholder.trim()) return [clean(placeholder), 'placeholder'];
    const title = attr(el, 'title');
    if (title && title.trim()) return [clean(title), 'title'];
    return [];
  }

  // --- the rest of a descriptor -------------------------------------------------------

  /** The states an element is in, as attributes and form state say. */
  function statesOf(el) {
    const states = [];
    const aria = (name) => attr(el, `aria-${name}`);
    const field = LABELABLE.has(el.localName) || el.localName === 'fieldset';
    if (aria('required') === 'true' || (field && el.required === true)) states.push('required');
    if (aria('disabled') === 'true' || (field && el.disabled === true)) states.push('disabled');
    if (aria('checked') === 'true' || (el.localName === 'input' && el.checked === true)) states.push('checked');
    const expanded = aria('expanded') === 'true' || (el.localName === 'summary' && el.parentElement?.localName === 'details' && el.parentElement.open);
    if (expanded) states.push('expanded');
    if (aria('selected') === 'true' || (el.localName === 'option' && el.selected === true)) states.push('selected');
    if (aria('readonly') === 'true' || (field && el.readOnly === true)) states.push('readonly');
    const invalid = aria('invalid');
    if (invalid && invalid !== 'false') states.push('invalid');
    return states;
  }

  /** The test id a page gave an element, or one of its own few ancestors. */
  function testIdOf(el) {
    for (const name of ['data-testid', 'data-test', 'data-qa', 'data-cy']) {
      const value = attr(el, name);
      if (value) return clean(value);
    }
    return '';
  }

  /** A form's name: its label, else its name attribute, else its title. `opts` as textOf() takes them. */
  function formName(form, ignore = [], opts = {}) {
    const ids = attr(form, 'aria-labelledby');
    if (ids) {
      const text = labelledBy(form, ids, ignore, opts);
      if (text) return text;
    }
    return clean(attr(form, 'aria-label') || attr(form, 'name') || attr(form, 'title') || '');
  }

  const ownerDocumentOf = Object.getOwnPropertyDescriptor(Node.prototype, 'ownerDocument').get;
  const baseUriOf = Object.getOwnPropertyDescriptor(Node.prototype, 'baseURI').get;
  const documentUrlOf = Object.getOwnPropertyDescriptor(Document.prototype, 'URL').get;

  /**
   * Where a form is sent, absolute, as HTML sends it: the submitter's
   * formaction when it has the attribute, else the form's action, made
   * absolute against the document's base; and when that is missing or
   * empty, the document's own URL, which a <base> does not change. Read
   * through the DOM's own getters, which a form's fields cannot shadow.
   * null when it is not a URL.
   */
  function formAction(form, submitter = null) {
    const written = submitter && has(submitter, 'formaction') ? attr(submitter, 'formaction') : attr(form, 'action');
    try {
      if (!written) return new URL(documentUrlOf.call(ownerDocumentOf.call(form))).href;
      return new URL(written, baseUriOf.call(form)).href;
    } catch {
      return null;
    }
  }

  /** The form an element belongs to, read past what its fields shadow. */
  function formOf(el) {
    if (el.localName === 'form') return el;
    const owner = LABELABLE.has(el.localName) || el.localName === 'fieldset' ? el.form : null;
    if (owner && owner.localName === 'form') return owner;
    return closest.call(el, 'form');
  }

  /** What a descriptor says of a form: { name, id, method, action }, the action masked. */
  function formPart(form, maskUrl, ignore = []) {
    const action = formAction(form);
    const part = {
      name: formName(form, ignore) || undefined,
      id: clean(attr(form, 'id') ?? '') || undefined,
      method: String(attr(form, 'method') || 'get').toUpperCase(),
      action: action ? clean(maskUrl ? maskUrl(action) : action, 300) : undefined,
    };
    if (!['GET', 'POST', 'DIALOG'].includes(part.method)) part.method = 'GET';
    return part;
  }

  /** The name a context entry has: its label, or for a row or a list item its text. */
  function contextName(el, role, ignore = []) {
    if (role === 'form') return formName(el, ignore);
    const ids = attr(el, 'aria-labelledby');
    if (ids) {
      const text = labelledBy(el, ids, ignore);
      if (text) return clean(text, CONTEXT_CHARS);
    }
    const label = attr(el, 'aria-label');
    if (label && label.trim()) return clean(label, CONTEXT_CHARS);
    if (role === 'row' || role === 'listitem') return textOf(el, CONTEXT_CHARS, ignore);
    if (el.localName === 'fieldset') {
      const legend = querySelector.call(el, ':scope > legend');
      if (legend) return textOf(legend, CONTEXT_CHARS, ignore);
    }
    if (role === 'table') {
      const caption = querySelector.call(el, ':scope > caption');
      if (caption) return textOf(caption, CONTEXT_CHARS, ignore);
    }
    return '';
  }

  const LANDMARKS = new Set(['main', 'navigation', 'banner', 'contentinfo', 'complementary', 'region', 'search', 'form', 'dialog', 'alertdialog']);
  const GROUPS = new Set(['row', 'listitem', 'group', 'tabpanel', 'toolbar', 'menu', 'menubar', 'table', 'grid', 'tree']);

  /**
   * The landmarks and groups `el` is in, the nearest CONTEXT_MAX, outermost
   * first: ['main', 'form "Edit post"', 'row "Spring update"']. A group is
   * named only when it has a name; a row or list item by its text.
   */
  function contextOf(el, ignore = []) {
    const found = [];
    let node = flatParent(el);
    for (let i = 0; node && i < CONTEXT_LEVELS && found.length < CONTEXT_MAX; i++, node = flatParent(node)) {
      // A list or table a person writes in an editor is what they typed,
      // and a group never described says nothing.
      if (node.isContentEditable || matchesAny(node, ignore)) continue;
      const role = roleOf(node);
      if (!role || (!LANDMARKS.has(role) && !GROUPS.has(role))) continue;
      const name = contextName(node, role, ignore);
      if (GROUPS.has(role) && !name) continue;
      found.push(name ? `${role} ${JSON.stringify(name)}` : role);
    }
    return found.reverse();
  }

  /** Whether `el` itself matches one of `selectors`, one that cannot be tested counting as a match. */
  function matchesAny(el, selectors) {
    if (!Array.isArray(selectors) || !selectors.length || el.nodeType !== ELEMENT) return false;
    for (const selector of selectors) {
      try {
        if (matches.call(el, selector)) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  /**
   * Whether `el`, or what holds it up to the document, through the hosts of
   * the shadow roots it is in, matches one of `selectors` (the pageIgnore
   * list, from ignoreSelectors()). Each selector is tested on its own, so
   * that one cannot change what another matches, and one that cannot be
   * tested counts as a match: an element is never described because a
   * selector failed.
   */
  function ignoredBy(el, selectors) {
    if (!Array.isArray(selectors) || !selectors.length) return false;
    for (let node = el; node; ) {
      for (const selector of selectors) {
        try {
          if (closest.call(node, selector)) return true;
        } catch {
          return true;
        }
      }
      const scope = getRootNode.call(node);
      node = scope.nodeType === FRAGMENT ? scope.host : null;
    }
    return false;
  }

  /**
   * The pageIgnore selectors the page can parse, each on its own, or [] for
   * none, of at most the 100 the worker sends (PAGE_IGNORE_MAX in
   * policy.js). One it cannot parse is left out rather than failing the rest.
   * They are never joined into one: Chrome closes a bracket or a string
   * left open at the end of a selector, so `[data-account` alone matches
   * what it says, but joined to the next it would swallow it.
   */
  function ignoreSelectors(selectors) {
    const valid = [];
    const probe = root.document?.createDocumentFragment();
    for (const raw of Array.isArray(selectors) ? selectors.slice(0, 100) : []) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      try {
        probe?.querySelector(raw);
        valid.push(raw.trim());
      } catch {
        // Not a selector this page's engine reads.
      }
    }
    return Object.freeze(valid);
  }

  /** The most elements ignoredFrames() looks at for frames in shadow roots; past it, every frame counts as ignored. */
  const FRAME_SCAN = 100_000;

  /**
   * The indexes in window.frames of this document's frames whose <iframe>,
   * <frame> or <object> is under one of `selectors` (ignoreSelectors()'s
   * list), those in shadow roots included, for the worker to keep the
   * frames below them from being described. A document too large to look
   * through has all its frames counted.
   */
  function ignoredFrames(selectors) {
    const doc = root.document;
    const windows = root.frames;
    if (!selectors.length || !doc?.documentElement || !windows?.length) return [];
    const all = Array.from({ length: windows.length }, (_, i) => i);
    const owners = [];
    const scopes = [doc.documentElement];
    let looked = 0;
    while (scopes.length) {
      const scope = scopes.pop();
      const walker = doc.createTreeWalker(scope, 1 /* NodeFilter.SHOW_ELEMENT */);
      for (let el = scope.nodeType === ELEMENT ? scope : walker.nextNode(); el; el = walker.nextNode()) {
        if (++looked > FRAME_SCAN) return all;
        const tag = el.localName;
        if (tag === 'iframe' || tag === 'frame' || tag === 'object') owners.push(el);
        const shadow = shadowOf(el);
        if (shadow) scopes.push(shadow);
      }
    }
    const out = [];
    for (const owner of owners) {
      if (!ignoredBy(owner, selectors)) continue;
      let shown = null;
      try {
        shown = owner.contentWindow;
      } catch {
        shown = null;
      }
      for (let i = 0; shown && i < windows.length; i++) {
        if (windows[i] !== shown) continue;
        out.push(i);
        break;
      }
    }
    return out;
  }

  /** `d` cut down until its JSON is at most DESCRIPTOR_BYTES: the least telling parts first. */
  function fit(d) {
    if (bytesOf(d) <= DESCRIPTOR_BYTES) return d;
    for (const key of ['context', 'label', 'placeholder', 'testId', 'autocomplete', 'id']) {
      delete d[key];
      if (bytesOf(d) <= DESCRIPTOR_BYTES) return d;
    }
    if (d.form) delete d.form.action;
    for (const key of ['name', 'field']) {
      if (typeof d[key] === 'string') d[key] = clean(d[key], 40);
      if (bytesOf(d) <= DESCRIPTOR_BYTES) return d;
    }
    delete d.form;
    return d;
  }

  /**
   * Describe the element an event names (see targetOf()): the nearest
   * interactive element from it, or it. `opts.ignore` is ignoreSelectors()'s
   * result: an element under one of the selectors is described only as
   * `{ignored: true}`. `opts.maskUrl` masks the form's action (mask.js), or
   * is null with Mask credentials off.
   */
  function describe(target, { ignore = [], maskUrl = null } = {}) {
    let el = target;
    if (el && el.nodeType === TEXT) el = flatParent(el);
    if (el && el.nodeType === DOCUMENT) return { role: 'document' };
    if (!el || el.nodeType !== ELEMENT) return {};
    if (el === el.ownerDocument.documentElement || el === el.ownerDocument.body) {
      return ignoredBy(el, ignore) ? { ignored: true } : { role: 'document', tag: el.localName };
    }
    if (ignoredBy(el, ignore)) return { ignored: true };
    const node = interactiveFrom(el);
    // Reached through a slot, the control can be in a part of a shadow tree never described.
    if (node !== el && ignoredBy(node, ignore)) return { ignored: true };
    const role = roleOf(node);
    const [name, nameFrom] = nameOf(node, role, ignore);
    const label = labelOf(node, ignore);
    const d = {
      role: role ?? undefined,
      name: name || undefined,
      nameFrom,
      tag: node.localName,
      type: node.localName === 'input' || node.localName === 'button' ? String(attr(node, 'type') ?? '').toLowerCase() || undefined : undefined,
      field: clean(attr(node, 'name') ?? '') || undefined,
      id: clean(attr(node, 'id') ?? '') || undefined,
      autocomplete: clean(attr(node, 'autocomplete') ?? '', 100) || undefined,
      placeholder: clean(attr(node, 'placeholder') ?? '') || undefined,
      testId: testIdOf(node) || undefined,
      label: label && label !== name ? label : undefined,
    };
    const states = statesOf(node);
    if (states.length) d.state = states;
    const form = formOf(node);
    // A form elsewhere, under an element never described, as a field's
    // form attribute can name one, is left out.
    if (form && !ignoredBy(form, ignore)) d.form = formPart(form, maskUrl, ignore);
    const context = contextOf(node, ignore);
    if (context.length) d.context = context;
    const box = rectOf.call(node);
    d.rect = [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)];
    const scope = getRootNode.call(node);
    if (scope.nodeType === FRAGMENT && scope.mode) d.shadow = scope.mode;
    for (const key of Object.keys(d)) if (d[key] === undefined) delete d[key];
    return fit(d);
  }

  /**
   * The element an event happened to. composedPath() stops at the host of a
   * closed shadow root, so the root is opened with chrome.dom and the
   * element found inside it: at the pointer for a pointer event (`point`,
   * [x, y] in the frame), the focused one otherwise. If that fails, the host.
   */
  function targetOf(event, { point = null } = {}) {
    let node = event.composedPath?.()[0] ?? event.target;
    if (node && node.nodeType === TEXT) node = flatParent(node);
    if (node && node.nodeType === FRAGMENT) node = node.host ?? null;
    for (let depth = 0; depth < 8 && node && node.nodeType === ELEMENT; depth++) {
      if (node.shadowRoot) break;
      const shadow = shadowOf(node);
      if (!shadow) break;
      let inner = null;
      try {
        inner = point ? shadow.elementFromPoint(point[0], point[1]) : shadow.activeElement;
      } catch {
        inner = null;
      }
      if (!inner || inner === node || getRootNode.call(inner) !== shadow) break;
      node = inner;
    }
    return node;
  }

  // --- fields whose value is a credential ----------------------------------------------

  /** Fields that have been type=password while the agent watched: they stay masked after a show-password toggle. */
  const passwords = new WeakSet();

  /** Note the password fields in `scope` (a document, a form), so that a toggle to text later does not unmask them. */
  function notePasswords(scope) {
    try {
      if (scope?.localName === 'input') {
        if (String(attr(scope, 'type') ?? '').toLowerCase() === 'password') passwords.add(scope);
        return;
      }
      const found = scope?.querySelectorAll ? Element.prototype.querySelectorAll.call(scope.nodeType === DOCUMENT ? scope.documentElement : scope, 'input[type=password i]') : [];
      for (const input of found) passwords.add(input);
    } catch {
      // A scope the page took apart meanwhile.
    }
  }

  /** Fields whose value has been a card number while the agent watched: they stay masked, as passwords do. */
  const cards = new WeakSet();

  /** autocomplete tokens and the reason each masks. */
  const AUTOCOMPLETE = new Map([
    ['current-password', 'password'],
    ['new-password', 'password'],
    ['one-time-code', 'one-time-code'],
    ['cc-number', 'card'],
    ['cc-csc', 'card-security-code'],
    ['cc-exp', 'card'],
    ['cc-exp-month', 'card'],
    ['cc-exp-year', 'card'],
  ]);

  /** The autocomplete tokens of an element, lower-cased: `billing cc-number` is ['billing', 'cc-number']. */
  const autocompleteOf = (el) => String(attr(el, 'autocomplete') ?? '').toLowerCase().split(/\s+/).filter(Boolean);

  /**
   * Why an element's value is a credential by what it is called, or null:
   * its autocomplete tokens (`billing cc-number`, `section-a cc-csc`), or
   * the words of its name, id or accessible name (aria-labelledby,
   * aria-label, its label, its placeholder, its title), by the words that
   * mask a request field of that name (mask.js): passwordConfirm, userPin.
   */
  function nameReason(el, opts = {}) {
    for (const token of autocompleteOf(el)) {
      const reason = AUTOCOMPLETE.get(token);
      if (reason) return reason;
    }
    const words = root.netcaptureMask?.keyReason;
    if (!words) return null;
    const ids = attr(el, 'aria-labelledby');
    for (const name of [attr(el, 'name'), attr(el, 'id'), ids ? labelledBy(el, ids) : '', attr(el, 'aria-label'), labelOf(el, [], opts), attr(el, 'placeholder'), attr(el, 'title')]) {
      if (!name) continue;
      const reason = words(name);
      if (reason) return reason;
    }
    return null;
  }

  /**
   * Why a field's value is a credential, or null: it is, or has been, a
   * password field; or its autocomplete, name, id or accessible name says
   * so (nameReason()). Only fields that hold what a person types. Split
   * boxes are compositeReason()'s, a value typed valueReason()'s. `opts` as
   * labelOf() takes them.
   */
  function fieldReason(el, opts = {}) {
    if (!el || el.nodeType !== ELEMENT || !typedInto(el)) return null;
    if (passwords.has(el)) return 'password';
    if (el.localName === 'input' && String(attr(el, 'type') ?? '').toLowerCase() === 'password') {
      passwords.add(el);
      return 'password';
    }
    if (cards.has(el)) return 'card';
    return nameReason(el, opts);
  }

  /**
   * Why a value typed into a field is a credential, by the value: a card
   * number, whole or, in text of at most 4 KB, written in groups (mask.js),
   * unless the field's name or id says it holds an identifier (an order id,
   * a phone number). Once it is, the field stays one.
   */
  function valueReason(el, value) {
    const mask = root.netcaptureMask;
    if (!mask || !el || el.nodeType !== ELEMENT || typeof value !== 'string' || value.length < 12) return null;
    if (cards.has(el)) return 'card';
    const names = [attr(el, 'name') ?? '', attr(el, 'id') ?? ''];
    if (!names.every((name) => mask.cardsAllowed(name, ''))) return null;
    if (!mask.cardIn(value)) return null;
    cards.add(el);
    return 'card';
  }

  /**
   * Whether a value typed into a field could be a card number still being
   * typed (mask.js cardStart()), as when a person stops before its last
   * digits, unless the field's name or id says it holds an identifier. The
   * field does not stay one: the value may yet be something else.
   */
  function cardStartIn(el, value) {
    const mask = root.netcaptureMask;
    if (!mask?.cardStart || !el || el.nodeType !== ELEMENT || typeof value !== 'string' || value.length < 12) return false;
    if (![attr(el, 'name') ?? '', attr(el, 'id') ?? ''].every((name) => mask.cardsAllowed(name, ''))) return false;
    return mask.cardStart(value);
  }

  /** Why a custom listbox's choices are credentials, by what it, or the combobox it belongs to, is called. */
  function choiceReason(el) {
    return el && el.nodeType === ELEMENT ? nameReason(el) : null;
  }

  // --- fields ---------------------------------------------------------------------------
  //
  // What a person types into or chooses, as the agent records it: a text
  // field, a choice (a select, a checkbox, a radio, a slider, a date), a file
  // input, an editable region, and split boxes taken as one field.

  const TEXT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number']);
  const CHOICE_TYPES = new Set(['checkbox', 'radio', 'range', 'color', 'date', 'datetime-local', 'month', 'week', 'time']);
  const formElements = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'elements').get;

  /** The element where the editable region `el` is in begins: the outermost editable element above it, in the flat tree. */
  function editingHost(el) {
    let host = el;
    for (let node = flatParent(el), depth = 0; node && node.isContentEditable && depth < 200; node = flatParent(node), depth++) host = node;
    return host;
  }

  /**
   * The field a person edits at `node`, or null: { el, kind }, kind being
   * `text` (a text field or a textarea), `choice`, `file` or `editable` (and
   * `el` then the region's host). Read through the input's own type, which
   * the DOM gives as it reads it.
   */
  function fieldOf(node) {
    let el = node;
    if (el && el.nodeType === TEXT) el = flatParent(el);
    if (!el || el.nodeType !== ELEMENT) return null;
    if (el.isContentEditable) return { el: editingHost(el), kind: 'editable' };
    switch (el.localName) {
      case 'textarea':
        return { el, kind: 'text' };
      case 'select':
        return { el, kind: 'choice' };
      case 'input': {
        const type = el.type;
        if (type === 'file') return { el, kind: 'file' };
        if (TEXT_TYPES.has(type)) return { el, kind: 'text' };
        if (CHOICE_TYPES.has(type)) return { el, kind: 'choice' };
        return null;
      }
      default:
        return null;
    }
  }

  /** The most controls compositeOf() looks through around a field. */
  const CONTROLS_MAX = 2000;
  /** The fewest boxes, and the most, that make a composite field. */
  const BOXES_MIN = 3;
  const BOXES_MAX = 32;

  /**
   * The controls a person sees, in document order, around `el`: its form's,
   * or those of its document or shadow root when it has no form. Hidden
   * inputs, fieldsets and outputs are not among them.
   */
  function controlsOf(el) {
    const form = formOf(el);
    let list;
    if (form) list = formElements.call(form);
    else {
      const scope = getRootNode.call(el);
      list = scope.querySelectorAll ? scope.querySelectorAll('input, select, textarea, button') : [];
    }
    const out = [];
    for (const control of list) {
      if (out.length >= CONTROLS_MAX) break;
      const tag = control.localName;
      if (tag === 'fieldset' || tag === 'output' || tag === 'object') continue;
      if (tag === 'input' && control.type === 'hidden') continue;
      out.push(control);
    }
    return out;
  }

  /** A box of split boxes: a text input of one character, or of 3 or 4 for a card number's groups. Its size, or 0. */
  function boxSize(el) {
    if (!el || el.localName !== 'input' || !['text', 'tel', 'number', 'password', 'search'].includes(el.type)) return 0;
    const max = el.maxLength;
    return max === 1 || max === 3 || max === 4 ? max : 0;
  }

  /**
   * The split boxes `el` is one of, in order, or null: a run of at least
   * BOXES_MIN adjacent text inputs of one character each, or of 3 or 4
   * characters each (a card number's groups), in one form, with no other
   * control between them. They are one field, whose value is theirs joined.
   */
  function compositeOf(el) {
    const size = boxSize(el);
    if (!size) return null;
    const single = size === 1;
    const form = formOf(el);
    const controls = controlsOf(el);
    const i = controls.indexOf(el);
    if (i === -1) return null;
    const fits = (other) => {
      const n = boxSize(other);
      return n !== 0 && (n === 1) === single && formOf(other) === form;
    };
    let a = i;
    let b = i;
    while (a > 0 && fits(controls[a - 1]) && b - a < BOXES_MAX - 1) a -= 1;
    while (b < controls.length - 1 && fits(controls[b + 1]) && b - a < BOXES_MAX - 1) b += 1;
    return b - a + 1 >= BOXES_MIN ? controls.slice(a, b + 1) : null;
  }

  /**
   * Why split boxes hold a credential, or null: one-time-code when they are
   * boxes of one digit (inputmode numeric) or any has the one-time-code
   * autocomplete token; else what any box says of itself (fieldReason());
   * else card when their joined value is a card number.
   */
  function compositeReason(boxes, joined = '', opts = {}) {
    if (!Array.isArray(boxes) || !boxes.length) return null;
    const numeric = (box) => String(attr(box, 'inputmode') ?? '').toLowerCase() === 'numeric';
    if (boxSize(boxes[0]) === 1 && boxes.every(numeric)) return 'one-time-code';
    if (boxes.some((box) => autocompleteOf(box).includes('one-time-code'))) return 'one-time-code';
    for (const box of boxes) {
      const reason = fieldReason(box, opts);
      if (reason) return reason;
    }
    if (valueReason(boxes[0], joined)) {
      for (const box of boxes) cards.add(box);
      return 'card';
    }
    return null;
  }

  /** The listbox an option is in, and the combobox that controls it, if any: the element a choice of it is a choice of. */
  function chooserOf(option) {
    let listbox = null;
    for (let node = flatParent(option), depth = 0; node && depth < 12; node = flatParent(node), depth++) {
      if (roleOf(node) === 'listbox') {
        listbox = node;
        break;
      }
    }
    if (!listbox) return null;
    const id = attr(listbox, 'id');
    if (id) {
      const scope = getRootNode.call(listbox);
      const quoted = root.CSS?.escape ? root.CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
      try {
        const owner = scope.querySelector?.(`[aria-controls~="${quoted}"], [aria-owns~="${quoted}"]`);
        if (owner) return owner;
      } catch {
        // An id no selector can name.
      }
    }
    return listbox;
  }

  root.netcaptureDescribe = Object.freeze({
    LEVELS,
    NAME_CHARS,
    DESCRIPTOR_BYTES,
    describe,
    targetOf,
    actOn: interactiveFrom,
    roleOf,
    nameOf,
    textOf,
    statesOf,
    formName,
    flatChildren,
    inEditable,
    holdsValue,
    contextOf,
    ignoreSelectors,
    ignoredBy,
    matchesAny,
    ignoredFrames,
    formAction,
    formOf,
    fieldReason,
    valueReason,
    cardStartIn,
    choiceReason,
    notePasswords,
    fieldOf,
    controlsOf,
    compositeOf,
    compositeReason,
    chooserOf,
  });
})(globalThis);
