// What a chunk's digest holds of the screens its pages showed, and how a
// project's screens are made of those facts (docs/export.md, Screens). Pure.
//
// A screen is a page as a person saw it: by origin and the template of its
// top-level document's URL, a hash route (#/orders/42) included, and a
// query parameter that routes it (?page=edit) when one does. A chunk's
// digest keeps, for each screen its pages visited, what they offered: the
// title and first heading, forms, links, clickable controls and
// url-attributes, read from each top-level document's HTML (html.mjs
// pageFacts()) and from the outlines of its top frame; and what a person did
// there: the clicks and submits recorded, and how often it was visited, by
// its documents and by its navigate events, a single-page app's routes
// included. Facts only, masked: names and texts as a report may keep them
// (mask.mjs), links and actions by their templates and query names, never
// their values, and of a field only its name and type.
//
// A document is top-level when it is of its tab's main frame, as a navigate
// event names it, or the document a page began with names it, or, as
// release 1.0.0 filed a document under the page before it, the document of
// the URL a page is titled with; without frames, as an imported HAR may be,
// when it is the document its page began with, or the first of its page. A
// redirect is no visit: the document it leads to is, the same request's
// next hop, or without request ids, as a DevTools HAR has none, the
// document its Location names. A document Chrome prerendered is none
// either: the navigate event of its activation is. A same-document
// navigation to the screen the tab already showed, as an anchor in the
// page, is no visit, but the query names it was made with count, as a
// route's do. The main frame of each tab, the screen it showed, the pages
// whose first document was read, the families of siblings whose facts were
// kept, and how many events the capture had before, are carried from one
// seq to the next in the state createScreenDigest() finishes with, so that
// an event is named by its `n` (e<n>), as view=events numbers it. The state
// is cached with the digest, and keeps a URL, a redirect's next hop or one a
// page is titled with, as the digest keys one: by its skeleton and its query
// names, never the values in it. A document is compared with such a URL
// whole while the reader holds the state, from seq to seq of one run, and
// by its key only once the state is read back from the cache.

import { pageFacts, snapshotRefs } from './html.mjs';
import { looksLikeToken, maskedUrl, maskedValue } from './mask.mjs';
import { ruleMatchesPath } from './rules.mjs';
import { buildTemplates, pathTemplate, screenSkeleton, screenTemplate, segmentShape, skeletonOf, tailOf } from './templates.mjs';

const dict = () => Object.create(null);
const setOwn = (obj, key, value) => Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
const own = (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined);
const bump = (counts, key, by = 1) => setOwn(counts, key, (own(counts, key) ?? 0) + by);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => typeof v === 'string' && v !== '';
const clip = (text, max = 80) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** Whether two HAR times are the same instant, whatever way each is written. */
const sameTime = (a, b) => typeof a === 'string' && typeof b === 'string' && (a === b || (Number.isFinite(Date.parse(a)) && Date.parse(a) === Date.parse(b)));

/** How many of each one screen's facts a digest keeps, and how many distinct texts of each. */
export const SCREEN_LIMITS = Object.freeze({ forms: 50, fields: 100, links: 500, controls: 300, attrs: 100, clicks: 500, submits: 100, texts: 5, titles: 20, routes: 12, combinations: 48, queries: 20, evidence: 3, refs: 300 });
/** The roles a person presses: a click on one is a click of a button or a clickable anchor, whichever role the page gave it. */
export const PRESS_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'none', 'generic', 'presentation', '']);
/** How many pages' screens the state carried from seq to seq remembers, for the clicks on them, and how many pages whose first document was read. */
const PAGES_KEPT = 50;
const TOPS_KEPT = 200;
/**
 * How many screens of one family of siblings, paths alike but for one
 * segment (/posts/<slug>), a capture keeps the forms, links and buttons
 * of: the others' visits and titles are kept, and how many of their pages
 * were not read is counted (`more.pages`), so that a digest stays smaller
 * than the HTML it reads however many posts a blog has. And how many
 * families and screens the state carried from seq to seq remembers.
 */
const FAMILY_KEPT = 100;
const FAMILIES_KEPT = 2000;
const FAMILIES_CARRIED = 200;

/** A short hash of a text (FNV-1a, 32 bits, in base 36), as the state names a screen by. */
function shortHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}
/** The kinds of event that record what a person did, as Actions does. */
const ACTIONS = new Set(['click', 'input', 'submit', 'key', 'scroll', 'file', 'drag']);
/** Navigations that show a screen: a document loaded, a route, a page restored, a tab open at Start, a prerendered page shown. */
const VISITS = new Set(['load', 'same-document', 'back-forward', 'existing', 'prerender']);
/** A query parameter's value that may route a page: a word, not an id, a number or a token. */
const ROUTE_WORD = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;
/** The roles of an outline's fields, and the type each is read as. */
const FIELD_ROLES = { textbox: 'text', searchbox: 'search', combobox: 'select', listbox: 'select', checkbox: 'checkbox', radio: 'radio', spinbutton: 'number', slider: 'range', switch: 'checkbox' };

/** A word that is a token, as a link's text can be an invite's: one masked as a token, or a JWT clipped after its header. */
const tokenWord = (word) => looksLikeToken(word.replace(/…$/, '')) || /^eyJ[\w-]{4,}\.[\w-]/.test(word);

/** A piece of a name, a word or a value of a URL in it, as a report keeps it: masked as a value sent under `name` is, or as a token whatever its name. */
function maskedPiece(name, piece) {
  if (!piece) return piece;
  const masked = maskedValue(name, '', piece);
  if (masked.masked) return String(masked.value);
  return tokenWord(piece) || segmentShape(piece) === 'token' ? '[masked:token]' : piece;
}

/**
 * A word of a name, as a report keeps it: a token or a card number masked;
 * and of a URL or a query written as text, as an invite or a reset link
 * shows itself, each of its path segments that is a token, and each value
 * of its query and fragment that is one or is sent under a name that says
 * so (`?token=`, `#access_token=`), its names kept.
 */
function maskedWord(word) {
  const whole = maskedPiece('name', word);
  if (whole !== word || !/[/?#&=]/.test(word)) return whole;
  return word
    .split(/([/?#&])/)
    .map((part, i) => {
      if (i % 2) return part;
      const eq = part.indexOf('=');
      return eq === -1 ? maskedPiece('', part) : `${part.slice(0, eq)}=${maskedPiece(part.slice(0, eq), part.slice(eq + 1))}`;
    })
    .join('');
}

/**
 * A name a page gave, as a report may keep it: whitespace collapsed,
 * masked whole as a value is, and each word masked as maskedWord() says,
 * then clipped.
 */
export function maskedName(text, max = 80) {
  const collapsed = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const whole = maskedValue('name', '', collapsed);
  if (whole.masked) return String(whole.value);
  return clip(collapsed.split(' ').map(maskedWord).join(' '), max);
}

/**
 * The key a control's name is matched by, whatever the case and spacing
 * the page and the agent read it with, its numbers made one: "Select post
 * 3" and "Select post 12" are one control of a table's rows.
 */
export function nameKey(name) {
  return maskedName(name, 80).toLowerCase().replace(/\d+(?:[.,]\d+)*/g, '#');
}

/**
 * The class of role a control and a click are matched by: `link` for a
 * link, as a clickable anchor to `#` is, and `press` for anything else a
 * person presses, a button, a menu item, a tab or an element a script
 * answers, whichever of these roles the page and the agent gave it.
 */
export const roleClass = (role) => (role === 'link' ? 'link' : 'press');

/** The key a control and its clicks are matched by: its role's class and its name's key, as `press select post #`. */
export const controlKey = (role, name) => `${roleClass(role)} ${nameKey(name)}`;

/** A control's key without its role's class: its name's key. */
const nameOfKey = (key) => key.slice(key.indexOf(' ') + 1);

/** A URL's query names, sorted and once each, as a link's target keeps them. */
function queryNames(url) {
  return [...new Set([...url.searchParams.keys()].map((name) => clip(name, 40)))].sort();
}

/**
 * The query parameters of `url` that may route the screen it shows, as
 * [name, value] pairs sorted by name: each of words, its value neither
 * masked, a number, an id nor a token, or one a route rule names.
 */
function routePairs(url, rules) {
  const ruled = new Set((rules?.route ?? []).filter((r) => r.by.in === 'query' && ruleMatchesPath(r, 'GET', url.origin, url.pathname)).map((r) => r.by.at));
  const pairs = [];
  const seen = new Set();
  for (const [name, value] of url.searchParams) {
    if (seen.has(name)) continue;
    seen.add(name);
    const masked = maskedValue(name, '', value);
    if (!ruled.has(name) && (masked.masked || !ROUTE_WORD.test(value) || segmentShape(value) !== null)) continue;
    pairs.push([clip(name, 40), clip(String(masked.value), 40)]);
  }
  return { pairs: pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)), ruled };
}

/**
 * A URL's target as the facts key it: its screen skeleton (a hash route
 * kept), its query names, and the parameters that may route the screen it
 * leads to, with their values (routePairs()), which the screens it is
 * linked from keep until routing is decided; null for one that is not
 * http(s).
 */
function targetOf(href, rules) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const screen = screenSkeleton(href, { rules, method: 'GET' });
  if (!screen) return null;
  // A hash route is the screen whatever the query of the document it is in.
  const route = /^#!?\//.test(url.hash);
  const names = route ? [] : queryNames(url);
  const { pairs, ruled } = route ? { pairs: [], ruled: new Set() } : routePairs(url, rules);
  return { screen, query: names, routes: pairs, ruled, key: `${screen}${names.length ? `?${names.join('&')}` : ''}` };
}

/** An action's target as forms key it: its origin and skeleton path, and its query names. */
function actionOf(href, method, rules) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const skeleton = skeletonOf(href, { rules, method });
  if (!skeleton || !/^https?:$/.test(url.protocol)) return null;
  const names = queryNames(url);
  return { url: `${skeleton.origin}${skeleton.path}`, query: names, key: `${skeleton.origin}${skeleton.path}${names.length ? `?${names.join('&')}` : ''}` };
}

/** Count `text` among a fact's texts, at most SCREEN_LIMITS.texts of them, masked. */
function addText(texts, text, max = 60) {
  const name = maskedName(text, max);
  if (!name) return;
  if (own(texts, name) !== undefined || Object.keys(texts).length < SCREEN_LIMITS.texts) bump(texts, name);
}

/** A screen's record in a digest, fresh. */
function blankScreen(screen, query) {
  return {
    screen,
    query,
    loads: 0,
    docs: 0,
    navs: 0,
    methods: dict(),
    titles: dict(),
    ntitles: dict(),
    h1: dict(),
    queries: dict(),
    forms: dict(),
    links: dict(),
    controls: dict(),
    attrs: dict(),
    clicks: dict(),
    here: dict(),
    submits: dict(),
    outlines: 0,
    snaps: 0,
    refs: dict(),
    more: dict(),
    latest: dict(),
    evidence: { r: [], e: [] },
  };
}

/**
 * The URLs of each state createScreenDigest() finished with, whole, by the
 * state: in memory only, for the digest of the seq after it, which the
 * reader hands the same state in the same run. The state itself, which the
 * cache keeps, holds only their keys; one read back from the cache has no
 * entry here.
 */
const WHOLE = new WeakMap();

/**
 * The screens of one chunk's digest, as digest.mjs feeds them: document()
 * for each document entry, with the n of its entry and when its page
 * began; event() for each event, in order; finish() for { screens,
 * activity, state }. `rules` are the --rules; `state` what finish()
 * returned for the seq before, or null.
 */
export function createScreenDigest({ rules = null, state = null } = {}) {
  const screens = dict();
  const activity = { actions: 0, clicks: 0, navigates: 0, outlines: 0 };
  const frames = new Map(Object.entries(isObject(state?.frames) ? state.frames : {}).filter(([, frame]) => str(frame)));
  // The screen each page's document showed, by its key: a click after a
  // route change is of what that document offered too.
  const pageScreens = new Map(Object.entries(isObject(state?.pages) ? state.pages : {}).filter(([, at]) => isObject(at) && str(at.screen) && typeof at.query === 'string'));
  let events = Number.isSafeInteger(state?.events) ? state.events : 0;
  // The pages whose first document was read, with its request id, for the next hop of a redirect.
  const tops = new Map(Object.entries(isObject(state?.tops) ? state.tops : {}).filter(([, id]) => id === null || str(id)));
  // The screen each tab showed last, by its navigations, by the key of its record.
  const shown = new Map(Object.entries(isObject(state?.shown) ? state.shown : {}).filter(([, key]) => str(key)));
  // The tabs whose document was open before recording started, and not loaded since: what it loaded then was not recorded.
  const before = new Set((Array.isArray(state?.before) ? state.before : []).filter(str));
  // The URLs of the state whole, when the seq before finished with it in this run (WHOLE).
  const whole = isObject(state) ? WHOLE.get(state) : undefined;
  // The pages whose top-level document so far was a redirect without a request id, with the key of the URL its Location names (urlKey()): the next hop; and that URL whole, while the reader holds the state.
  const hops = new Map(Object.entries(isObject(state?.hops) ? state.hops : {}).filter(([, key]) => str(key)));
  const hopUrls = new Map(whole?.hops ?? []);
  // The URLs pages were titled with, the latest TOPS_KEPT: release 1.0.0 titled a page with its document's. Whole, each with its key, while the reader holds the state, and by their keys alone once it is read back from the cache.
  const titledUrls = new Map(whole?.titled ?? []);
  const titledKeys = new Set(whole ? whole.keys : (Array.isArray(state?.titled) ? state.titled : []).filter(str));
  // The screens of each family of siblings whose facts were kept, across the capture (FAMILY_KEPT), each by a short hash of its skeleton.
  const families = new Map(
    Object.entries(isObject(state?.families) ? state.families : {})
      .filter(([, members]) => Array.isArray(members))
      .map(([family, members]) => [family, new Set(members.filter(str).slice(0, FAMILY_KEPT))]),
  );
  // The records of this digest whose screen's facts are not kept.
  const folded = new Set();
  const conventions = rules?.conventions ?? null;
  // The values of each query parameter of words a screen was visited with, by its skeleton, for screenOf(); and a link's target, by its target.
  const candidates = new Map();
  const linkCandidates = new Map();

  const tabKey = (tab) => (tab === undefined || tab === null ? null : String(tab));

  /** The record of the screen `href` shows, by its skeleton and the query parameters that may route it; null for no http(s) URL. */
  function screenOf(href) {
    let url;
    try {
      url = new URL(href);
    } catch {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const screen = screenSkeleton(href, { rules, method: 'GET' });
    if (!screen) return null;
    const { pairs, ruled } = routePairs(url, rules);
    const names = capped(candidates, screen, pairs, ruled);
    const queryOf = () => pairs.map(([n, v]) => `${encodeURIComponent(n)}=${encodeURIComponent(v)}`).join('&');
    let query = queryOf();
    // So many ways their values combine are no routes either: the parameter
    // with the most values is made `*` until the screen's records are few.
    const records = () => Object.values(screens).filter((s) => s.screen === screen).length;
    while (query && !own(screens, `${screen}?${query}`) && records() >= SCREEN_LIMITS.combinations) {
      const widest = pairs.filter(([n, v]) => v !== '*' && !ruled.has(n)).sort((a, b) => names.get(b[0]).values.size - names.get(a[0]).values.size || cmp(a[0], b[0]))[0];
      if (!widest) break;
      names.get(widest[0]).over = true;
      for (const pair of pairs) if (pair[0] === widest[0]) pair[1] = '*';
      query = queryOf();
    }
    const key = query ? `${screen}?${query}` : screen;
    let record = own(screens, key);
    if (!record) record = created(setOwn(screens, key, blankScreen(screen, query))[key]);
    return record;
  }

  /** The families of siblings a screen's skeleton is of: its path with each of its literal segments made `*`. */
  function familiesOf(screen) {
    const at = screen.indexOf('/', screen.indexOf('//') + 2);
    if (at === -1) return [];
    const head = screen.slice(0, at);
    const segments = screen.slice(at).split('/');
    const out = [];
    segments.forEach((segment, i) => {
      if (!i || !segment || segment.startsWith('{:')) return;
      const around = [...segments];
      around[i] = '*';
      out.push(`${head}${around.join('/')}`);
    });
    return out;
  }

  /** A record just made: its screen's facts are kept unless FAMILY_KEPT other screens of one of its families had theirs. */
  function created(record) {
    const id = shortHash(record.screen);
    const of = familiesOf(record.screen);
    if (of.some((family) => families.get(family)?.size >= FAMILY_KEPT && !families.get(family).has(id))) {
      folded.add(record);
      return record;
    }
    for (const family of of) {
      const members = families.get(family) ?? new Set();
      members.add(id);
      // The latest families first: one forgotten counts from what it has since.
      families.delete(family);
      families.set(family, members);
      if (families.size > FAMILIES_KEPT) families.delete(families.keys().next().value);
    }
    return record;
  }

  /**
   * Values are counted per parameter, of a screen or of a link's target:
   * one that takes more than SCREEN_LIMITS.routes routes nothing, and its
   * values are `*` from then on, whatever the others' are. A rule's
   * parameter is always kept. `pairs` are changed in place; returns the
   * values seen of each parameter of `key`.
   */
  function capped(seenBy, key, pairs, ruled) {
    let names = seenBy.get(key);
    if (!names) {
      names = new Map();
      seenBy.set(key, names);
    }
    for (const pair of pairs) {
      if (ruled.has(pair[0])) continue;
      let seen = names.get(pair[0]);
      if (!seen) {
        seen = { values: new Set(), over: false };
        names.set(pair[0], seen);
      }
      if (!seen.over && !seen.values.has(pair[1]) && seen.values.size >= SCREEN_LIMITS.routes) seen.over = true;
      if (seen.over) pair[1] = '*';
      else seen.values.add(pair[1]);
    }
    return names;
  }

  /** The key of a screen's record: its skeleton and routing query. */
  const keyOf = ({ screen, query }) => (query ? `${screen}?${query}` : screen);

  /** The record of a screen by its skeleton and routing query, as pageScreens keeps them. */
  function recordOf(at) {
    const key = keyOf(at);
    return own(screens, key) ?? created(setOwn(screens, key, blankScreen(at.screen, at.query))[key]);
  }

  /** Remember the screen a page's document showed, for clicks after a route change; the last pages only. */
  function pageShows(page, record) {
    if (!str(page)) return;
    pageScreens.delete(page);
    pageScreens.set(page, { screen: record.screen, query: record.query });
    if (pageScreens.size > PAGES_KEPT) pageScreens.delete(pageScreens.keys().next().value);
  }

  /** A visit of the screen `href` shows: its record, with the query names it was visited with counted. */
  function visitOf(href) {
    const record = screenOf(href);
    if (!record) return null;
    const names = queryNames(new URL(href)).join('&');
    if (own(record.queries, names) !== undefined || Object.keys(record.queries).length < SCREEN_LIMITS.queries) bump(record.queries, names);
    else bump(record.more, 'queries');
    return record;
  }

  // A visit's evidence, the first 3 and the last of its documents and of its
  // navigations apart, each in its order, whichever of them is read first.
  const evidence = (record, kind, n) => {
    const list = record.evidence[kind];
    if (list.length < SCREEN_LIMITS.evidence) list.push(n);
    else list[SCREEN_LIMITS.evidence] = n;
  };

  /** Add a form to a screen's facts, by its method, action and query names, its fields and submitters merged by name. */
  function addForm(record, form, docUrl, from) {
    const target = actionOf(form.action ?? docUrl, form.method, rules);
    if (!target) return;
    const key = `${form.method} ${target.key}`;
    let f = own(record.forms, key);
    if (!f) {
      if (Object.keys(record.forms).length >= SCREEN_LIMITS.forms) return bump(record.more, 'forms');
      f = setOwn(record.forms, key, { method: form.method, action: target.url, query: target.query, n: 0, names: dict(), override: dict(), enctype: dict(), fields: dict(), submitters: dict(), tokens: [], inert: 0, from: dict() })[key];
    }
    f.n += 1;
    bump(f.from, from);
    if (form.name) addText(f.names, form.name, 80);
    if (form.override) bump(f.override, form.override);
    if (form.enctype) bump(f.enctype, clip(form.enctype, 60));
    if (form.inert) f.inert += 1;
    for (const token of form.tokens ?? []) if (!f.tokens.includes(token) && f.tokens.length < 20) f.tokens.push(clip(token, 80));
    (form.fields ?? []).forEach((field, i) => {
      const name = clip(String(field.name), 80);
      let fact = own(f.fields, name);
      if (!fact) {
        if (Object.keys(f.fields).length >= SCREEN_LIMITS.fields) return;
        fact = setOwn(f.fields, name, { n: 0, at: Infinity, types: dict(), required: 0 })[name];
      }
      // Where it is in its form: the page's HTML says so before an outline.
      fact.at = Math.min(fact.at, from === 'html' || from === 'snapshot' ? i : 1000 + i);
      fact.n += 1;
      bump(fact.types, clip(String(field.type ?? 'text'), 20));
      if (field.required) fact.required += 1;
      if (field.multiple) fact.multiple = true;
      if (field.accept) fact.accept = clip(String(field.accept), 80);
      if (Array.isArray(field.options)) {
        fact.options ??= [];
        for (const option of field.options) {
          const value = clip(String(maskedValue(name, '', String(option)).value), 80);
          if (!fact.options.includes(value) && fact.options.length < 20) fact.options.push(value);
        }
      }
    });
    for (const submitter of form.submitters ?? []) {
      const action = submitter.action ? actionOf(submitter.action, submitter.method ?? form.method, rules) : null;
      const method = submitter.method ?? form.method;
      const skey = `${submitter.name ?? ''}\t${action ? `${method} ${action.key}` : ''}`;
      let s = own(f.submitters, skey);
      if (!s) {
        if (Object.keys(f.submitters).length >= SCREEN_LIMITS.fields) continue;
        s = setOwn(f.submitters, skey, { name: submitter.name ? clip(String(submitter.name), 80) : null, texts: dict(), n: 0, ...(action ? { method, action: action.url, query: action.query } : {}) })[skey];
      }
      s.n += 1;
      addText(s.texts, submitter.text, 80);
    }
  }

  /** Add a link to a screen's facts, by its method and target: the fact it counts in, or null for one not kept. */
  function addLink(record, link, from) {
    let key;
    let fields;
    if (link.scheme) {
      key = `scheme ${clip(link.scheme, 20)}`;
      fields = { scheme: clip(link.scheme, 20) };
    } else {
      const method = String(link.method ?? 'GET');
      const target = method === 'GET' ? targetOf(link.url, rules) : actionOf(link.url, method, rules);
      if (!target) return null;
      key = `${method} ${target.key}`;
      fields = { method, url: target.screen ?? target.url, query: target.query };
      // A GET's parameters that may route its target, with their values, for buildScreens() to name the screen it leads to.
      if (target.routes?.length) {
        capped(linkCandidates, key, target.routes, target.ruled);
        key = `${key}\t${target.routes.map(([n, v]) => `${encodeURIComponent(n)}=${encodeURIComponent(v)}`).join('&')}`;
        fields.routes = target.routes;
      }
    }
    let l = own(record.links, key);
    if (!l) {
      if (Object.keys(record.links).length >= SCREEN_LIMITS.links) {
        bump(record.more, 'links');
        return null;
      }
      l = setOwn(record.links, key, { ...fields, n: 0, most: 0, texts: dict(), via: dict(), rel: dict(), download: 0, remote: 0, inert: 0, from: dict() })[key];
    }
    l.n += 1;
    bump(l.from, from);
    // A mailto: or a tel: link's text is most often its address, a person's: none is kept.
    if (!link.scheme) addText(l.texts, link.text);
    if (link.via) bump(l.via, clip(String(link.via), 40));
    if (link.rel) bump(l.rel, clip(String(link.rel), 40));
    if (link.download) l.download += 1;
    if (link.remote) l.remote += 1;
    if (link.inert) l.inert += 1;
    return l;
  }

  /**
   * Add a clickable control to a screen's facts, by the class of its role
   * and the key of its name; an outline's implicit button, a clickable
   * anchor or an element a script answers, which it does not tell apart,
   * by `any` and its name, for screenJson() to find among the others.
   */
  function addControl(record, control, from) {
    const name = maskedName(control.name);
    const key = control.implicit ? `any ${nameKey(name)}` : controlKey(control.role, name);
    let c = own(record.controls, key);
    if (!c) {
      if (Object.keys(record.controls).length >= SCREEN_LIMITS.controls) return bump(record.more, 'controls');
      c = setOwn(record.controls, key, { n: 0, names: dict(), roles: dict(), via: dict(), opens: dict(), href: null, inert: 0, from: dict() })[key];
    }
    c.n += 1;
    bump(c.from, from);
    if (name) addText(c.names, name, 80);
    bump(c.roles, clip(String(control.role ?? 'button'), 20));
    bump(c.via, clip(String(control.via ?? from), 40));
    if (control.opens && Object.keys(c.opens).length < SCREEN_LIMITS.texts) bump(c.opens, maskedName(control.opens, 80));
    if (control.href) c.href = clip(String(control.href), 20);
    if (control.inert) c.inert += 1;
  }

  function addAttr(record, attr) {
    const target = actionOf(attr.url, 'GET', rules);
    if (!target) return;
    const key = `${attr.element} ${attr.attr} ${target.key}`;
    let a = own(record.attrs, key);
    if (!a) {
      if (Object.keys(record.attrs).length >= SCREEN_LIMITS.attrs) return bump(record.more, 'attrs');
      a = setOwn(record.attrs, key, { element: clip(String(attr.element), 40), attr: clip(String(attr.attr), 80), url: target.url, query: target.query, n: 0 })[key];
    }
    a.n += 1;
  }

  /**
   * A page's facts (pageFacts() or an outline's) added to the screen
   * `record`; each link's `most` is the most links to its target one page
   * held, as a table's rows hold one each.
   */
  function addFacts(record, facts, docUrl, from) {
    if (folded.has(record)) {
      bump(record.more, 'pages');
      return;
    }
    for (const form of facts.forms) addForm(record, form, docUrl, from);
    const here = new Map();
    for (const link of facts.links) {
      const l = addLink(record, link, from);
      if (l) here.set(l, (here.get(l) ?? 0) + 1);
    }
    for (const [l, k] of here) l.most = Math.max(l.most ?? 0, k);
    for (const control of facts.controls) addControl(record, control, from);
    for (const attr of facts.attrs ?? []) addAttr(record, attr);
  }

  /**
   * Whether a document entry is of its tab's top frame (see the header):
   * of its tab's main frame, when the tab's is known; else the document
   * its page began with (`began` its startedDateTime, when the seq has the
   * page), or the first of its page that the capture has; or the next hop
   * of a redirect that was.
   */
  function topDocument(entry, began) {
    if (entry._target) return false;
    const tab = tabKey(entry._tabId);
    const frame = str(entry._frameId) ? entry._frameId : null;
    const main = tab === null ? undefined : frames.get(tab);
    if (main !== undefined && frame !== null) return frame === main;
    // Release 1.0.0 began a page when Chrome committed its document, titled
    // with the frame's URL, and filed the document under the page before
    // it, the first under none: a document of a tab whose main frame is not
    // known yet, of a URL a page was titled with, is of that main frame.
    if (main === undefined && tab !== null && frame !== null && isTitled(entry.request?.url)) {
      frames.set(tab, frame);
      return true;
    }
    const ref = str(entry.pageref) ? entry.pageref : null;
    if (!ref) return false;
    const requestId = str(entry._requestId) ? entry._requestId : null;
    const first = !tops.has(ref) && (began === undefined || sameTime(began, entry.startedDateTime));
    if (first) {
      tops.set(ref, requestId);
      if (tops.size > TOPS_KEPT) tops.delete(tops.keys().next().value);
      if (tab !== null && frame !== null) frames.set(tab, frame);
      nextHop(ref, entry, requestId);
      return true;
    }
    // The next hop of a redirect the page began with: by its request id, or without one by the URL its Location named.
    if (requestId !== null && tops.get(ref) === requestId) return true;
    const next = hops.get(ref);
    if (next === undefined) return false;
    const url = hopUrls.get(ref);
    if (url !== undefined ? url !== urlOf(entry.request?.url) : next !== urlKey(entry.request?.url)) return false;
    hops.delete(ref);
    hopUrls.delete(ref);
    nextHop(ref, entry, requestId);
    return true;
  }

  /** Whether a page is titled with `href`: that URL, or one of its key when the state from the cache knows the page by its key alone. */
  const isTitled = (href) => titledUrls.has(urlOf(href)) || titledKeys.has(urlKey(href));

  /** A URL without its fragment, as a request is made, or null. */
  function urlOf(href, base = undefined) {
    try {
      const url = new URL(String(href), base);
      url.hash = '';
      return url.href;
    } catch {
      return null;
    }
  }

  /**
   * A URL as the cached state keeps it: by its key as a form's action is
   * (actionOf()), its origin, the skeleton of its path and its query names,
   * as the digest keys every URL, never a value of its query nor a segment
   * of its path that is surely a value, so that a one-time code or a token
   * in a page's URL or a redirect's never reaches the cache. Its fragment is
   * no part of it. Null for one that is no http(s) URL.
   */
  function urlKey(href) {
    return href === null ? null : (actionOf(String(href), 'GET', rules)?.key ?? null);
  }

  /** Remember where a top-level redirect without a request id leads, by its Location, for the hop after it. */
  function nextHop(ref, entry, requestId) {
    const status = Number.isInteger(entry.response?.status) ? entry.response.status : 0;
    if (requestId !== null || status < 300 || status >= 400) return;
    const headers = Array.isArray(entry.response?.headers) ? entry.response.headers : [];
    const location = str(entry.response?.redirectURL) ? entry.response.redirectURL : headers.find((h) => isObject(h) && String(h.name).toLowerCase() === 'location' && str(h.value))?.value;
    const to = location ? urlOf(location, entry.request?.url) : null;
    const key = urlKey(to);
    if (!key) return;
    hops.delete(ref);
    hops.set(ref, key);
    hopUrls.delete(ref);
    hopUrls.set(ref, to);
    if (hops.size > TOPS_KEPT) {
      const oldest = hops.keys().next().value;
      hops.delete(oldest);
      hopUrls.delete(oldest);
    }
  }

  /** A page of the capture, as its HAR gives it: the URL it is titled with, when it is one. */
  function page(p) {
    if (!isObject(p) || !str(p.title) || !/^https?:\/\//i.test(p.title)) return;
    const url = urlOf(p.title);
    const key = urlKey(url);
    if (!key) return;
    titledUrls.delete(url);
    titledUrls.set(url, key);
    // The oldest go first: those known by their keys alone, read back from the cache, then the others.
    while (titledUrls.size + titledKeys.size > TOPS_KEPT) {
      if (titledKeys.size) titledKeys.delete(titledKeys.values().next().value);
      else titledUrls.delete(titledUrls.keys().next().value);
    }
  }

  /**
   * A document entry, normalised (cli/lib/normalise.mjs): a visit of its
   * screen, with its HTML's facts, when it is top-level. `kind` is what the
   * digest classified it as (digest.mjs classify()): a document is one by
   * its resource type, or by its HTML when its HAR names no type, as
   * Firefox's and a proxy's do.
   */
  function document(entry, n, began, kind = null) {
    if (!(String(entry._resourceType ?? '').toLowerCase() === 'document' || kind === 'document') || !isObject(entry.request) || typeof entry.request.url !== 'string') return;
    if (entry._prerender === true || !topDocument(entry, began)) return;
    const status = Number.isInteger(entry.response?.status) ? entry.response.status : 0;
    // A redirect shows nothing: the document it leads to is the visit.
    if (status >= 300 && status < 400) return;
    const record = visitOf(entry.request.url);
    if (!record) return;
    pageShows(entry.pageref, record);
    record.loads += 1;
    bump(record.methods, String(entry.request.method ?? 'GET').toUpperCase().slice(0, 20));
    evidence(record, 'r', n);
    const content = isObject(entry.response?.content) ? entry.response.content : {};
    if (typeof content.text !== 'string' || !content.text || content.encoding === 'base64' || !/html/i.test(String(content.mimeType ?? ''))) return;
    const facts = pageFacts(content.text, { url: entry.request.url, conventions });
    record.docs += 1;
    if (facts.title) addText(record.titles, facts.title, 80);
    if (facts.h1) addText(record.h1, facts.h1, 80);
    addFacts(record, facts, entry.request.url, 'html');
  }

  /** The facts of an outline's nodes (docs/events.md, outline/1): its forms with their fields and submitters, its links and its buttons. */
  function outlineFacts(nodes, docUrl) {
    const facts = { forms: [], links: [], controls: [] };
    const open = [];
    for (const node of nodes.slice(0, 2000)) {
      if (!isObject(node)) continue;
      const d = Number.isSafeInteger(node.d) && node.d >= 0 ? node.d : 0;
      while (open.length && open[open.length - 1].d >= d) open.pop();
      const form = open.length ? open[open.length - 1].form : null;
      const role = str(node.role) ? node.role : '';
      if (role === 'form') {
        const method = ['GET', 'POST', 'DIALOG'].includes(node.method) ? node.method : 'GET';
        let action = docUrl;
        if (str(node.action)) {
          try {
            action = new URL(node.action, docUrl).href;
          } catch {
            action = null;
          }
        }
        if (action === null) continue;
        const f = { name: str(node.name) ? node.name : null, method, action, override: null, enctype: null, inert: false, fields: [], submitters: [], tokens: [] };
        facts.forms.push(f);
        open.push({ d, form: f });
        continue;
      }
      if (Object.hasOwn(FIELD_ROLES, role) && str(node.field)) {
        if (form) form.fields.push({ name: node.field, type: str(node.type) ? node.type : FIELD_ROLES[role] });
        continue;
      }
      if (role === 'button') {
        if (form && !node.implicit && (node.type === 'submit' || node.type === 'image')) form.submitters.push({ name: str(node.field) ? node.field : null, text: str(node.name) ? node.name : 'Submit' });
        else if (!(form && node.type === 'reset')) facts.controls.push({ role: 'button', name: str(node.name) ? node.name : '', via: 'outline', ...(node.implicit ? { implicit: true } : {}) });
        continue;
      }
      if (role === 'link' && str(node.href)) {
        try {
          facts.links.push({ url: new URL(node.href, docUrl).href, text: str(node.name) ? node.name : '' });
        } catch {
          /* not a URL */
        }
      }
    }
    return facts;
  }

  /**
   * A DOM snapshot of a screen's top frame, its documents put back from
   * their blobs by the reader (reader.mjs snapshotBodies()): what its
   * top document offered, read through its data-nc-* attributes as the
   * page's HTML is (html.mjs pageFacts()), and the resources its documents
   * and stylesheet parts name that it stored no body for (`refs`, each
   * URL masked as a report prints it, mask.mjs maskedUrl()), with
   * whether only a lazy image named one and whether its tab's document
   * was open before recording started, for `coverage --resources`. A
   * snapshot whose document was not read, as one over --max-body, adds
   * nothing.
   */
  function snapshotFacts(record, e) {
    const detail = isObject(e.detail) ? e.detail : {};
    const top = isObject(detail.doc) && typeof detail.doc.text === 'string' && detail.doc.text ? detail.doc.text : null;
    if (!top) return;
    record.snaps += 1;
    const facts = pageFacts(top, { url: e.url, conventions });
    if (facts.h1) addText(record.h1, facts.h1, 80);
    addFacts(record, facts, e.url, 'snapshot');
    if (folded.has(record)) return;
    const stored = new Set();
    for (const r of Array.isArray(detail.resources) ? detail.resources : []) if (isObject(r) && str(r.url)) stored.add(r.url.split('#')[0]);
    const tab = tabKey(e.tab);
    const opened = tab !== null && before.has(tab);
    const texts = [{ text: top }];
    for (const frame of Array.isArray(detail.frames) ? detail.frames : []) if (typeof frame?.doc?.text === 'string') texts.push({ text: frame.doc.text });
    for (const part of Array.isArray(detail.parts) ? detail.parts : []) if (typeof part?.text === 'string' && /^text\/css\b/i.test(String(part.mimeType ?? ''))) texts.push({ text: part.text, css: true });
    for (const { text, css } of texts) {
      for (const [raw, ref] of snapshotRefs(text, { css })) {
        if (stored.has(raw)) continue;
        // Kept as a report prints it: a signed URL's signature masked, here and in the cached digest.
        const url = maskedUrl(raw);
        let fact = own(record.refs, url);
        if (!fact) {
          if (Object.keys(record.refs).length >= SCREEN_LIMITS.refs) {
            bump(record.more, 'refs');
            continue;
          }
          fact = setOwn(record.refs, url, { n: 0, lazy: 0, before: 0 })[url];
        }
        fact.n += 1;
        if (ref.lazy) fact.lazy += 1;
        if (opened) fact.before += 1;
      }
    }
  }

  /** An event of the capture, in order: visits, clicks and submits of its screens, and its outlines' facts. */
  function event(e) {
    const n = events;
    events += 1;
    if (!isObject(e) || !str(e.kind)) return;
    if (ACTIONS.has(e.kind)) activity.actions += 1;
    if (e.kind === 'navigate' && e.top === true) {
      activity.navigates += 1;
      const tab = tabKey(e.tab);
      if (tab !== null && str(e.frame) && !frames.has(tab)) frames.set(tab, e.frame);
    }
    if (e.top !== true || !str(e.url)) return;
    if (e.kind === 'navigate') {
      if (!VISITS.has(e.how)) return;
      const record = visitOf(e.url);
      if (!record) return;
      const tab = tabKey(e.tab);
      const key = keyOf(record);
      // An anchor in the page, or a route of the screen the tab showed: no visit.
      if (e.how === 'same-document' && tab !== null && shown.get(tab) === key) return;
      if (tab !== null) shown.set(tab, key);
      if (tab !== null && e.how === 'existing') before.add(tab);
      else if (tab !== null && e.how !== 'same-document') before.delete(tab);
      if (e.how !== 'same-document') pageShows(e.page, record);
      record.navs += 1;
      if (str(e.title)) addText(record.ntitles, e.title, 80);
      evidence(record, 'e', n);
    } else if (e.kind === 'click') {
      const role = str(e.role) ? e.role : '';
      if (!PRESS_ROLES.has(role)) return;
      activity.clicks += 1;
      const record = screenOf(e.url);
      if (!record) return;
      const key = controlKey(role, e.name ?? '');
      const at = str(e.page) ? pageScreens.get(e.page) : undefined;
      const document = at ? recordOf(at) : null;
      for (const into of document && document !== record ? [record, document] : [record]) {
        if (own(into.clicks, key) !== undefined || Object.keys(into.clicks).length < SCREEN_LIMITS.clicks) bump(into.clicks, key);
        else bump(into.more, 'clicks');
      }
      // The clicks made while the screen itself showed: a document's, not one of its routes'.
      if (own(record.here, key) !== undefined || Object.keys(record.here).length < SCREEN_LIMITS.clicks) bump(record.here, key);
    } else if (e.kind === 'submit') {
      const record = screenOf(e.url);
      if (!record) return;
      const method = str(e.override) && /^[A-Z]{1,16}$/.test(e.override) ? e.override : str(e.method) ? String(e.method).toUpperCase() : 'GET';
      let href = e.url;
      if (str(e.action)) {
        try {
          href = new URL(e.action, e.url).href;
        } catch {
          return;
        }
      }
      const target = actionOf(href, method, rules);
      if (!target) return;
      const key = `${method} ${target.url}`;
      if (own(record.submits, key) !== undefined || Object.keys(record.submits).length < SCREEN_LIMITS.submits) bump(record.submits, key);
    } else if (e.kind === 'outline' || e.kind === 'snapshot' || e.kind === 'screenshot') {
      if (str(e.skipped)) return;
      const record = screenOf(e.url);
      if (!record) return;
      const t = typeof e.t === 'number' && Number.isFinite(e.t) ? e.t : null;
      const was = own(record.latest, e.kind);
      if (!was || (t !== null && (was.t === null || t >= was.t))) setOwn(record.latest, e.kind, { n, t });
      if (e.kind === 'snapshot') return snapshotFacts(record, e);
      if (e.kind !== 'outline') return;
      activity.outlines += 1;
      record.outlines += 1;
      // An outline the same as one before names it, and adds nothing.
      if (!isObject(e.detail) || !Array.isArray(e.detail.nodes)) return;
      addFacts(record, outlineFacts(e.detail.nodes, e.url), e.url, 'outline');
    }
  }

  /** The families the state carries to the next seq: those of two screens or more, the latest FAMILIES_CARRIED. */
  function familiesKept() {
    const out = dict();
    for (const [family, members] of [...families].filter(([, m]) => m.size > 1).slice(-FAMILIES_CARRIED)) setOwn(out, family, [...members]);
    return out;
  }

  function finish() {
    const state = { frames: Object.fromEntries(frames), events, pages: Object.fromEntries(pageScreens), tops: Object.fromEntries(tops), shown: Object.fromEntries(shown), before: [...before], hops: Object.fromEntries(hops), titled: [...new Set([...titledKeys, ...titledUrls.values()])], families: familiesKept() };
    WHOLE.set(state, { titled: new Map(titledUrls), keys: new Set(titledKeys), hops: new Map(hopUrls) });
    return { screens, activity, state };
  }

  return { page, document, event, finish };
}

// --- a project's screens, from its digests -------------------------------------

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const ORIGIN_PATH = /^([a-z][a-z0-9+.-]*:\/\/[^/#]+)(\/[^#]*)?(#.*)?$/i;
const addCounts = (into, from) => {
  for (const [k, v] of Object.entries(from ?? {})) setOwn(into, k, (own(into, k) ?? 0) + v);
  return into;
};
/** Counts as a list, most first, then by key. */
const ranked = (counts) => Object.entries(counts ?? {}).sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));
const top = (counts) => ranked(counts)[0]?.[0] ?? null;
const sortedCounts = (counts) => Object.fromEntries(Object.entries(counts ?? {}).sort((a, b) => cmp(a[0], b[0])));
/** Texts as a list, most first, `max` of them. */
const textsOf = (counts, max = SCREEN_LIMITS.texts) => ranked(counts).slice(0, max).map(([text, count]) => ({ text, count }));
/** How many queries of visits at least must carry a parameter for it to route a screen, of all its visits. */
const ROUTE_SHARE = 0.8;
/** The types of a form's fields a person types into, whose values are theirs: no route. */
const FREE_TEXT = new Set(['text', 'search', 'email', 'tel', 'url', 'number', 'textarea', 'password', 'date', 'datetime-local', 'month', 'week', 'time', 'color', 'range']);

/** A screen's URL parts: { origin, path, route }, `route` its hash route with its # (or ''). */
export function splitScreen(screen) {
  const m = ORIGIN_PATH.exec(screen);
  if (!m) return { origin: screen, path: '/', route: '' };
  return { origin: m[1], path: m[2] || '/', route: m[3] ?? '' };
}

/**
 * A titles' template: the one title they share, or what they share at the
 * start and the end with `{…}` between, at a word's edge, as "{…} – Blog".
 */
export function titleTemplate(titles) {
  const list = [...new Set(titles)];
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  let prefix = list[0];
  let suffix = list[0];
  for (const t of list.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < t.length && prefix[i] === t[i]) i += 1;
    prefix = prefix.slice(0, i);
    let j = 0;
    while (j < suffix.length && j < t.length && suffix[suffix.length - 1 - j] === t[t.length - 1 - j]) j += 1;
    suffix = suffix.slice(suffix.length - j);
  }
  const word = /[\p{L}\p{N}]/u;
  // At a word's edge: no part of a word on either side of {…}.
  while (prefix && word.test(prefix[prefix.length - 1])) prefix = prefix.slice(0, -1);
  while (suffix && word.test(suffix[0])) suffix = suffix.slice(1);
  const shortest = Math.min(...list.map((t) => t.length));
  if (prefix.length + suffix.length > shortest) suffix = suffix.slice(prefix.length + suffix.length - shortest);
  return `${prefix}{…}${suffix}`;
}

/** A fresh screen of the project, as its parts are merged into it. */
function blankPart() {
  return {
    visits: 0,
    loads: 0,
    navs: 0,
    docs: 0,
    outlines: 0,
    snaps: 0,
    withActions: 0,
    methods: dict(),
    titles: dict(),
    ntitles: dict(),
    h1: dict(),
    queries: dict(),
    forms: dict(),
    links: dict(),
    controls: dict(),
    attrs: dict(),
    clicks: dict(),
    here: dict(),
    submits: dict(),
    refs: dict(),
    more: dict(),
    latest: new Map(),
    captures: new Set(),
    evidence: [],
  };
}

function mergeForm(into, f) {
  into.n += f.n;
  addCounts(into.names, f.names);
  addCounts(into.override, f.override);
  addCounts(into.enctype, f.enctype);
  addCounts(into.from, f.from);
  into.inert += f.inert;
  for (const token of f.tokens) if (!into.tokens.includes(token)) into.tokens.push(token);
  for (const [name, field] of Object.entries(f.fields)) {
    const have = own(into.fields, name);
    if (!have) setOwn(into.fields, name, { ...field, types: addCounts(dict(), field.types), ...(field.options ? { options: [...field.options] } : {}) });
    else {
      have.at = Math.min(have.at ?? Infinity, field.at ?? Infinity);
      have.n += field.n;
      have.required += field.required;
      addCounts(have.types, field.types);
      if (field.multiple) have.multiple = true;
      if (field.accept && !have.accept) have.accept = field.accept;
      if (field.options) {
        have.options ??= [];
        for (const o of field.options) if (!have.options.includes(o) && have.options.length < 20) have.options.push(o);
      }
    }
  }
  for (const [key, s] of Object.entries(f.submitters)) {
    const have = own(into.submitters, key);
    if (!have) setOwn(into.submitters, key, { ...s, texts: addCounts(dict(), s.texts) });
    else {
      have.n += s.n;
      addCounts(have.texts, s.texts);
    }
  }
}

/** A link's facts, copied to be merged into. */
const copyLink = (l) => ({ ...l, texts: addCounts(dict(), l.texts), via: addCounts(dict(), l.via), rel: addCounts(dict(), l.rel), from: addCounts(dict(), l.from), captures: new Set(l.captures ?? []) });

/** Merge a link's facts into `have`'s. */
function mergeLink(have, l) {
  have.n += l.n;
  have.most = Math.max(have.most ?? 0, l.most ?? 0);
  have.download += l.download;
  have.remote += l.remote;
  have.inert += l.inert;
  for (const field of ['texts', 'via', 'rel', 'from']) addCounts(have[field], l[field]);
  for (const c of l.captures ?? []) have.captures.add(c);
}

/** A control's facts, copied to be merged into. */
const copyControl = (c) => ({ ...c, names: addCounts(dict(), c.names), roles: addCounts(dict(), c.roles), via: addCounts(dict(), c.via), opens: addCounts(dict(), c.opens), from: addCounts(dict(), c.from), seenWithActions: c.seenWithActions ?? 0 });

/** Merge a control's facts into `have`'s. */
function mergeControl(have, c) {
  have.n += c.n;
  have.inert += c.inert;
  have.href ??= c.href;
  have.seenWithActions += c.seenWithActions ?? 0;
  for (const field of ['names', 'roles', 'via', 'opens', 'from']) addCounts(have[field], c[field]);
}

/** Merge the facts of one digest's screen record, or of a part, into `into`; a record's counts are a capture's. */
function mergeFacts(into, from) {
  addCounts(into.methods, from.methods);
  addCounts(into.titles, from.titles);
  addCounts(into.ntitles, from.ntitles);
  addCounts(into.h1, from.h1);
  addCounts(into.queries, from.queries);
  addCounts(into.clicks, from.clicks);
  addCounts(into.here, from.here);
  addCounts(into.submits, from.submits);
  addCounts(into.more, from.more);
  into.docs += from.docs;
  into.outlines += from.outlines;
  into.snaps += from.snaps ?? 0;
  for (const [url, r] of Object.entries(from.refs ?? {})) {
    const have = own(into.refs, url);
    if (have) {
      have.n += r.n;
      have.lazy += r.lazy;
      have.before += r.before;
    } else if (Object.keys(into.refs).length < SCREEN_LIMITS.refs) setOwn(into.refs, url, { n: r.n, lazy: r.lazy, before: r.before });
    else bump(into.more, 'refs');
  }
  for (const [key, f] of Object.entries(from.forms)) {
    const have = own(into.forms, key);
    if (!have) setOwn(into.forms, key, { ...f, n: 0, names: dict(), override: dict(), enctype: dict(), from: dict(), fields: dict(), submitters: dict(), tokens: [], inert: 0 });
    mergeForm(into.forms[key], f);
  }
  for (const [key, l] of Object.entries(from.links)) {
    const have = own(into.links, key);
    if (!have) setOwn(into.links, key, copyLink(l));
    else mergeLink(have, l);
  }
  for (const [key, c] of Object.entries(from.controls)) {
    const have = own(into.controls, key);
    if (!have) setOwn(into.controls, key, copyControl(c));
    else mergeControl(have, c);
  }
  for (const [key, a] of Object.entries(from.attrs)) {
    const have = own(into.attrs, key);
    if (!have) setOwn(into.attrs, key, { ...a });
    else have.n += a.n;
  }
}

/**
 * Where an action or a link goes, templated as the project's requests are:
 * by the template its skeleton was given, else by a template of the
 * project's that its segments fit (a parameter fits any segment but a
 * reserved word), the one with the fewest parameters, else by its value
 * shapes alone. `templates` is buildInventory()'s object of template paths
 * by skeleton key; `extra` more template paths, by `${method} ${origin}`,
 * as those of screens no request loaded.
 */
export function createTargets(templates, extra = new Map()) {
  const patterns = new Map();
  const add = (key, path) => {
    if (!patterns.has(key)) patterns.set(key, new Set());
    patterns.get(key).add(path);
  };
  for (const [key, path] of Object.entries(templates ?? {})) {
    const space = key.indexOf(' ');
    const m = ORIGIN_PATH.exec(key.slice(space + 1));
    if (m) add(`${key.slice(0, space)} ${m[1]}`, path);
  }
  for (const [key, paths] of extra) for (const path of paths) add(key, path);
  const memo = new Map();
  const RESERVED = new Set(['new', 'edit', 'create', 'search', 'settings', 'export', 'me', 'all', 'count', 'bulk', 'api']);
  /** The template of `skeleton` (an origin and a skeleton path) for `method`: { origin, path }. */
  function template(method, skeleton) {
    const memoKey = `${method} ${skeleton}`;
    if (memo.has(memoKey)) return memo.get(memoKey);
    const m = ORIGIN_PATH.exec(skeleton);
    if (!m) return { origin: skeleton, path: '/' };
    const origin = m[1];
    const path = m[2] || '/';
    let found = own(templates, `${method} ${origin}${path}`) ?? null;
    if (found === null) {
      const segments = path.split('/');
      let best = null;
      for (const candidate of patterns.get(`${method} ${origin}`) ?? []) {
        const want = candidate.split('/');
        if (want.length !== segments.length) continue;
        let params = 0;
        const fits = want.every((w, i) => {
          if (/^\{[^}]+\}$/.test(w)) {
            params += 1;
            return segments[i] !== '' && !RESERVED.has(segments[i].toLowerCase());
          }
          return w === segments[i];
        });
        if (fits && (!best || params < best.params || (params === best.params && candidate < best.path))) best = { path: candidate, params };
      }
      found = best?.path ?? null;
    }
    if (found === null) found = pathTemplate(origin, path, method);
    const out = { origin, path: found };
    memo.set(memoKey, out);
    return out;
  }
  return template;
}

/**
 * The templates of a project's hash routes, as its paths' are made
 * (templates.mjs buildTemplates()): by the shapes of their segments, and
 * by three siblings or more whose titles' ends, or whose forms and buttons,
 * agree, the routes of each document apart. Returns templateOf(screen),
 * which names a screen's skeleton, or a template a report named by value
 * shapes alone, by its document's template and its route's.
 */
export function createRouteTemplates(captures, templates) {
  // A document's routes are one origin of their own to buildTemplates(): its template's, made a host.
  const originOf = (doc, bang) => `route://${encodeURIComponent(`${doc}#${bang}`)}`;
  const split = (screen) => {
    const hash = screen.indexOf('#');
    const raw = screen.slice(hash + 1);
    const bang = raw.startsWith('!') ? '!' : '';
    return { doc: screenTemplate(screen.slice(0, hash), templates), bang, path: raw.slice(bang.length).split('?')[0] || '/' };
  };
  const items = new Map();
  for (const capture of captures) {
    for (const digest of capture.digests) {
      for (const record of Object.values(digest.screens ?? {})) {
        if (!record.screen.includes('#')) continue;
        const { doc, bang, path } = split(record.screen);
        const origin = originOf(doc, bang);
        const key = `${origin}${path}`;
        let item = items.get(key);
        if (!item) {
          item = { method: 'GET', origin, path, calls: 0, facts: new Set(), tails: new Set() };
          items.set(key, item);
        }
        item.calls += Math.max(record.loads ?? 0, record.navs ?? 0, 1);
        // What a route offers, as a document's JSON keys tell its siblings apart: its forms' fields and its buttons.
        for (const [formKey, form] of Object.entries(record.forms ?? {})) for (const field of Object.keys(form.fields ?? {})) item.facts.add(`${formKey}\t${field}`);
        for (const controlKey of Object.keys(record.controls ?? {})) item.facts.add(`control\t${controlKey}`);
        for (const title of [...Object.keys(record.titles ?? {}), ...Object.keys(record.ntitles ?? {})]) {
          const tail = tailOf(title);
          if (tail) item.tails.add(tail);
        }
      }
    }
  }
  const list = [...items.values()].map(({ facts, tails, ...item }) => ({ ...item, keys: facts.size ? facts : null, titleTail: tails.size === 1 ? [...tails][0] : null }));
  const built = buildTemplates(list, null);
  const paths = dict();
  for (const [key, template] of built) setOwn(paths, key, template.path);
  const target = createTargets(paths);
  return function templateOf(screen) {
    if (!screen.includes('#')) return screenTemplate(screen, templates);
    const { doc, bang, path } = split(screen);
    return `${doc}#${bang}${target('GET', `${originOf(doc, bang)}${path}`).path}`;
  };
}

/**
 * A project's screens, from its captures' digests: `captures` as
 * buildInventory() takes them, each { id, digests, policy }; `inventory`
 * and `templates` what buildInventory() returned, with types 'all', whose
 * endpoints and channels each screen calls and whose templates name its
 * paths. Returns { screens, captures, target }: the screens; each capture
 * with whether it recorded actions and navigations; and the templating of
 * actions and links (createTargets()), as coverage.mjs reads them.
 */
export function buildScreens({ captures, rules = null, inventory, templates }) {
  const groups = new Map();
  const sorted = [...captures].sort((a, b) => cmp(a.id, b.id));
  const recorded = new Map();
  for (const capture of sorted) {
    let navigates = 0;
    let actions = 0;
    for (const d of capture.digests) {
      navigates += d.activity?.navigates ?? 0;
      actions += d.activity?.actions ?? 0;
    }
    recorded.set(capture.id, { navigates, actions: actions > 0 || capture.policy?.actions === true });
  }
  const templateOf = createRouteTemplates(sorted, templates);
  for (const capture of sorted) {
    const { actions } = recorded.get(capture.id);
    const pages = capture.policy?.pages ?? 'all';
    // A capture's visits of each part, by its documents and its navigations: the more of the two.
    const counted = new Map();
    for (const digest of capture.digests) {
      for (const record of Object.values(digest.screens ?? {})) {
        const { origin } = splitScreen(record.screen);
        if (rules?.ignores(origin)) continue;
        // Page activity is recorded on the capture's page sites only: on a
        // screen of another, nothing could have been clicked, unless an
        // event recorded there says the agent ran.
        const active = actions && (onSites(origin, pages) || record.navs > 0 || record.outlines > 0 || Object.keys(record.clicks ?? {}).length > 0 || Object.keys(record.submits ?? {}).length > 0);
        const template = templateOf(record.screen);
        let group = groups.get(template);
        if (!group) {
          group = new Map();
          groups.set(template, group);
        }
        let part = group.get(record.query);
        if (!part) {
          part = blankPart();
          group.set(record.query, part);
        }
        const tagged = { ...record, links: dict(), controls: dict() };
        for (const [key, l] of Object.entries(record.links)) setOwn(tagged.links, key, { ...l, captures: [capture.id] });
        for (const [key, c] of Object.entries(record.controls)) setOwn(tagged.controls, key, { ...c, seenWithActions: active ? c.n : 0 });
        mergeFacts(part, tagged);
        part.captures.add(capture.id);
        const c = counted.get(part) ?? { loads: 0, navs: 0, active: false };
        c.loads += record.loads;
        c.navs += record.navs;
        c.active ||= active;
        counted.set(part, c);
        for (const kind of ['r', 'e']) for (const n of record.evidence?.[kind] ?? []) part.evidence.push({ capture: capture.id, kind, n });
        for (const [kind, at] of Object.entries(record.latest ?? {})) {
          const key = `${capture.id}\t${kind}`;
          const was = part.latest.get(key);
          if (!was || (at.t !== null && (was.t === null || at.t >= was.t))) part.latest.set(key, { capture: capture.id, kind, ref: `e${at.n}`, t: at.t });
        }
      }
    }
    for (const [part, c] of counted) {
      const visits = Math.max(c.loads, c.navs);
      part.visits += visits;
      part.loads += c.loads;
      part.navs += c.navs;
      if (c.active) part.withActions += visits;
    }
  }

  // The fields a person types into a GET form, by the screen the form
  // sends them to: what they typed never routes it, whatever titles it
  // shows (a search's "Results for smith").
  const typed = new Map();
  for (const group of groups.values()) {
    for (const part of group.values()) {
      for (const form of Object.values(part.forms)) {
        if (form.method !== 'GET') continue;
        const to = screenTemplate(form.action, templates);
        for (const [name, field] of Object.entries(form.fields)) {
          if (!FREE_TEXT.has(top(field.types) ?? 'text')) continue;
          if (!typed.has(to)) typed.set(to, new Set());
          typed.get(to).add(name);
        }
      }
    }
  }

  // Query routing: a parameter that is on 80% of a screen's visits at
  // least, takes from 2 to 12 values, whose values show different titles
  // or forms, and that is no field a person types into a GET form sent
  // to it; or one a route rule names.
  const screens = [];
  // The parameters that route each template's screens, for the links to them.
  const routingOf = new Map();
  for (const [template, group] of groups) {
    const { origin, path } = splitScreen(template);
    const ruled = new Set((rules?.route ?? []).filter((r) => r.by.in === 'query' && ruleMatchesPath(r, 'GET', origin, path.split('#')[0])).map((r) => r.by.at));
    const routing = routingNames(group, ruled, typed.get(template) ?? new Set());
    routingOf.set(template, routing);
    const byRoute = new Map();
    for (const [query, part] of group) {
      const params = new URLSearchParams(query === '*' ? '' : query);
      const route = query === '*' ? '' : routing.filter((name) => params.has(name)).map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(params.get(name))}`).join('&');
      if (!byRoute.has(route)) byRoute.set(route, []);
      byRoute.get(route).push(part);
    }
    for (const [routing, parts] of byRoute) {
      const merged = blankPart();
      for (const part of parts) {
        mergeFacts(merged, part);
        for (const field of ['visits', 'loads', 'navs', 'withActions']) merged[field] += part[field];
        for (const c of part.captures) merged.captures.add(c);
        merged.evidence.push(...part.evidence);
        for (const [key, at] of part.latest) {
          const was = merged.latest.get(key);
          if (!was || (at.t !== null && (was.t === null || at.t >= was.t))) merged.latest.set(key, at);
        }
      }
      screens.push({ template, routing, part: merged });
    }
  }

  // Template paths of screens no request loaded, as a single-page app's
  // routes, so that a link to one is named as the screen is.
  const extra = new Map();
  for (const { template } of screens) {
    const { origin, path } = splitScreen(template);
    const key = `GET ${origin}`;
    if (!extra.has(key)) extra.set(key, new Set());
    extra.get(key).add(path);
  }
  const target = createTargets(templates, extra);
  const out = screens.map(({ template, routing, part }) => screenJson(template, routing, part, { inventory, target, routingOf, templateOf })).sort((a, b) => cmp(a.origin, b.origin) || cmp(a.path, b.path) || cmp(a.routing ?? '', b.routing ?? ''));
  return { screens: out, captures: sorted.map((c) => ({ id: c.id, actions: recorded.get(c.id).actions, navigations: recorded.get(c.id).navigates > 0 })), target };
}

/** Whether a screen's origin is on a capture's page sites, its policy's `pages`: 'all', or hosts and their subdomains (extension/policy.js onPageSites()). */
function onSites(origin, pages) {
  if (pages === 'all') return true;
  if (!Array.isArray(pages)) return false;
  let host;
  try {
    host = new URL(origin).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  return pages.some((site) => typeof site === 'string' && (host === site.toLowerCase() || host.endsWith(`.${site.toLowerCase()}`)));
}

/** The query parameters that route the screens of one template (see buildScreens()); `typed` the fields typed into a GET form sent to it. */
function routingNames(group, ruled, typed) {
  let visits = 0;
  const names = new Map();
  for (const [query, part] of group) {
    visits += part.visits;
    if (query === '*' || !query) continue;
    for (const [name, value] of new URLSearchParams(query)) {
      if (!names.has(name)) names.set(name, { visits: 0, values: new Map() });
      const n = names.get(name);
      n.visits += part.visits;
      if (!n.values.has(value)) n.values.set(value, []);
      n.values.get(value).push(part);
    }
  }
  const out = [];
  for (const [name, n] of names) {
    if (ruled.has(name)) {
      out.push(name);
      continue;
    }
    // A value `*` is one of more than a digest kept: too many to route.
    if (typed.has(name) || n.values.has('*') || n.values.size < 2 || n.values.size > SCREEN_LIMITS.routes || n.visits < visits * ROUTE_SHARE) continue;
    const titleOf = (parts) => top(parts.reduce((all, p) => addCounts(addCounts(all, p.titles), p.ntitles), dict()));
    const formsOf = (parts) => [...new Set(parts.flatMap((p) => Object.keys(p.forms)))].sort().join('\n');
    const values = [...n.values.values()];
    const distinct = (fn) => new Set(values.map(fn)).size === values.length;
    if (distinct(titleOf) || distinct(formsOf)) out.push(name);
  }
  return out.sort();
}

/** One screen as the screens report gives it (docs/export.md, The inventory format). */
function screenJson(template, routing, p, { inventory, target, routingOf, templateOf }) {
  const parts = splitScreen(template);
  const { origin } = parts;
  const path = `${parts.path}${parts.route}`;
  const titleCounts = Object.keys(p.titles).length ? p.titles : p.ntitles;
  const titles = textsOf(titleCounts, SCREEN_LIMITS.titles);
  const method = top(p.methods) ?? 'GET';
  const endpoints = [];
  const loads = [];
  const callsFrom = (list) => list.find((s) => s.screen === template)?.calls ?? 0;
  for (const e of inventory.endpoints) {
    const calls = callsFrom(e.screens);
    if (!calls) continue;
    if (e.kind === 'api') endpoints.push({ method: e.method, origin: e.origin, path: e.path, operation: e.operation ?? null, calls });
    else if (e.kind === 'static') {
      const type = top(e.types);
      if (type === 'stylesheet' || type === 'script' || type === 'font') loads.push({ type, origin: e.origin, path: e.path, calls, sourceMaps: e.sourceMaps ?? [] });
    }
  }
  const channels = (inventory.channels ?? []).map((c) => ({ kind: c.kind, origin: c.origin, path: c.path, opened: callsFrom(c.screens) })).filter((c) => c.opened > 0);
  const forms = Object.values(p.forms)
    .map((f) => {
      const override = top(f.override);
      const action = target(override ?? f.method, f.action);
      return {
        name: top(f.names),
        method: f.method,
        override,
        action: { ...action, query: f.query },
        enctype: top(f.enctype),
        count: f.n,
        inert: f.inert === f.n,
        from: sortedCounts(f.from),
        fields: Object.entries(f.fields)
          .sort((a, b) => (a[1].at ?? Infinity) - (b[1].at ?? Infinity) || cmp(a[0], b[0]))
          .map(([name, field]) => ({ name, type: top(field.types), seen: field.n, required: field.required > 0, ...(field.multiple ? { multiple: true } : {}), ...(field.accept ? { accept: field.accept } : {}), ...(field.options ? { options: field.options } : {}) })),
        submitters: Object.values(f.submitters)
          .map((s) => ({ name: s.name, text: top(s.texts), ...(s.action ? { method: s.method, action: { ...target(s.method, s.action), query: s.query } } : {}) }))
          .sort((a, b) => cmp(a.text ?? '', b.text ?? '') || cmp(a.name ?? '', b.name ?? '')),
        tokens: [...f.tokens].sort(),
      };
    })
    .sort((a, b) => cmp(a.action.origin, b.action.origin) || cmp(a.action.path, b.action.path) || cmp(a.method, b.method) || cmp(a.name ?? '', b.name ?? ''));
  // Links by where they go: the template of their target and, when its
  // screens are routed by a query parameter, the value they route it by
  // (`page=settings`), `*` for one of more values than a digest kept.
  const byTarget = new Map();
  for (const l of Object.values(p.links)) {
    let where;
    if (l.scheme) where = { scheme: l.scheme };
    else {
      const parts = splitScreen(l.url);
      const t = target(l.method, `${parts.origin}${parts.path}`);
      const hash = parts.route ? templateOf(`${t.origin}${t.path}${parts.route}`).slice(`${t.origin}${t.path}`.length) : '';
      const names = l.method === 'GET' ? (routingOf.get(`${t.origin}${t.path}${hash}`) ?? []) : [];
      const pairs = (l.routes ?? []).filter(([n]) => names.includes(n));
      const routed = pairs.some(([, v]) => v === '*') ? '*' : pairs.map(([n, v]) => `${encodeURIComponent(n)}=${encodeURIComponent(v)}`).join('&');
      where = { method: l.method, origin: t.origin, path: `${t.path}${hash}`, query: l.query, routing: routed || null };
    }
    const key = where.scheme ? `scheme ${where.scheme}` : `${where.method} ${where.origin}${where.path}?${where.query.join('&')}\t${where.routing ?? ''}`;
    const have = byTarget.get(key);
    if (have) mergeLink(have.l, l);
    else byTarget.set(key, { where, l: copyLink(l) });
  }
  const links = [...byTarget.values()]
    .map(({ where, l }) => ({ ...where, count: l.n, most: l.most ?? 0, captures: l.captures.size, texts: l.scheme ? [] : textsOf(l.texts), via: top(l.via), rel: top(l.rel), download: l.download > 0, remote: l.remote > 0, inert: l.inert === l.n, from: sortedCounts(l.from) }))
    .sort((a, b) => cmp(a.scheme ?? '', b.scheme ?? '') || cmp(a.origin ?? '', b.origin ?? '') || cmp(a.path ?? '', b.path ?? '') || cmp((a.query ?? []).join('&'), (b.query ?? []).join('&')) || cmp(a.routing ?? '', b.routing ?? '') || cmp(a.method ?? '', b.method ?? ''));
  // A form's submitter that an outline saw outside any form, as one in a form whose role is search: no control of its own.
  const submitterKeys = new Set(Object.values(p.forms).flatMap((f) => Object.values(f.submitters).flatMap((s) => Object.keys(s.texts).map((text) => controlKey('button', text)))));
  // An outline's implicit button is the clickable anchor or the element a
  // script answers that the page's HTML names alike, when it does; else a
  // control of its own, clicked by a click of either role.
  const byKey = dict();
  for (const [key, c] of Object.entries(p.controls)) if (!key.startsWith('any ')) setOwn(byKey, key, copyControl(c));
  for (const [key, c] of Object.entries(p.controls)) {
    if (!key.startsWith('any ')) continue;
    const into = own(byKey, `link ${nameOfKey(key)}`) ?? own(byKey, `press ${nameOfKey(key)}`);
    if (into) mergeControl(into, c);
    else setOwn(byKey, key, copyControl(c));
  }
  const clicksOf = (counts, key) => (key.startsWith('any ') ? (own(counts, `link ${nameOfKey(key)}`) ?? 0) + (own(counts, `press ${nameOfKey(key)}`) ?? 0) : (own(counts, key) ?? 0));
  const controls = Object.entries(byKey)
    .filter(([key, c]) => !(submitterKeys.has(key) && Object.keys(c.from).every((from) => from === 'outline')))
    .map(([key, c]) => {
      const names = textsOf(c.names);
      // What made it one: as the page's HTML says, when it does, and an outline's otherwise.
      const vias = Object.keys(c.via).some((v) => v !== 'outline') ? Object.fromEntries(Object.entries(c.via).filter(([v]) => v !== 'outline')) : c.via;
      // Its role as the page's HTML gives it, which matches its clicks.
      const roles = key.startsWith('link ') ? 'link' : key.startsWith('press ') && top(c.roles) === 'link' ? 'button' : top(c.roles);
      return { key, role: roles, name: names.length > 1 ? names[0].text.replace(/\d+(?:[.,]\d+)*/g, '{n}') : (names[0]?.text ?? ''), names, via: top(vias), opens: top(c.opens), href: c.href, count: c.n, clicks: clicksOf(p.clicks, key), clicksHere: clicksOf(p.here, key), seenWithActions: c.seenWithActions > 0, inert: c.inert === c.n, from: sortedCounts(c.from) };
    })
    .sort((a, b) => cmp(nameOfKey(a.key), nameOfKey(b.key)) || cmp(a.key, b.key));
  const attrs = Object.values(p.attrs)
    .map((a) => ({ element: a.element, attr: a.attr, ...target('GET', a.url), query: a.query, count: a.n }))
    .sort((a, b) => cmp(a.element, b.element) || cmp(a.attr, b.attr) || cmp(a.origin, b.origin) || cmp(a.path, b.path));
  const submits = ranked(p.submits).map(([key, count]) => {
    const space = key.indexOf(' ');
    return { method: key.slice(0, space), ...target(key.slice(0, space), key.slice(space + 1)), count };
  });
  const latest = [...p.latest.values()].sort((a, b) => cmp(a.capture, b.capture) || cmp(a.kind, b.kind)).map(({ capture, kind, ref }) => ({ capture, kind, ref }));
  // By capture, its documents before its navigations, each by its n.
  const evidence = [...p.evidence].sort((a, b) => cmp(a.capture, b.capture) || cmp(a.kind === 'r' ? 0 : 1, b.kind === 'r' ? 0 : 1) || a.n - b.n).map(({ capture, kind, n }) => ({ capture, ref: `${kind}${n}` }));
  return {
    method,
    origin,
    path,
    routing: routing || null,
    visits: p.visits,
    loads: p.loads,
    navigations: p.navs,
    captures: p.captures.size,
    visitsWithActions: p.withActions,
    title: titleTemplate(titles.map((t) => t.text)),
    titles,
    headings: textsOf(p.h1),
    from: { html: p.docs, outlines: p.outlines, snapshots: p.snaps },
    queries: Object.keys(p.queries).sort().map((names) => (names ? names.split('&') : [])),
    forms,
    links,
    controls,
    attrs,
    clicks: Object.values(p.clicks).reduce((n, v) => n + v, 0),
    submits,
    more: sortedCounts(p.more),
    endpoints: endpoints.sort((a, b) => b.calls - a.calls || cmp(a.origin, b.origin) || cmp(a.path, b.path) || cmp(a.method, b.method)),
    channels: channels.sort((a, b) => cmp(a.origin, b.origin) || cmp(a.path, b.path)),
    resources: loads.sort((a, b) => cmp(a.type, b.type) || cmp(a.origin, b.origin) || cmp(a.path, b.path)),
    latest,
    evidence: evidence.length <= 4 ? evidence : [...evidence.slice(0, 3), evidence[evidence.length - 1]],
    // What its snapshots named that they stored no body for, each URL masked as a report prints it (maskedUrl()).
    references: Object.entries(p.refs)
      .sort((a, b) => cmp(a[0], b[0]))
      .map(([url, r]) => ({ url, snapshots: r.n, ...(r.lazy === r.n ? { lazy: true } : {}), ...(r.before === r.n ? { before: true } : {}) })),
  };
}

