// What a project's captures never did of what its screens offered
// (docs/export.md, Coverage): the links never followed, the forms and the
// requests a link or a convention sends never sent, the fields of a form
// never sent, the buttons and clickable anchors never clicked, the
// downloads never fetched; and what is left out, links to other sites,
// mailto: and tel:, and logouts, counted. Pure: screens (screens.mjs) and
// the inventory (merge.mjs) in, plain JSON out, deterministic for the same
// captures.
//
// A link is followed when a screen of its target's template was visited
// with every query name the link has, or a GET of it was requested; its
// query's values do not count, its names do, so that ?page=2 that no visit
// carried is a page never seen; when the screens of its target are routed
// by a query parameter (?page=edit), by a visit of the screen of the
// link's value of it. A link to a hash route of a page that was
// visited, but by no capture that recorded navigations there, is not known
// to be followed or not, and counted as such: only a navigation shows a
// route. A form is submitted when a request of its
// method (a `_method` field's when it has one) and its action's template
// was made, and for a GET form one that carried one of its fields, or when
// a submit of it was recorded; its fields that no such request sent are
// listed as partly covered. A button or a clickable anchor is clicked when
// a click was recorded on its screen of the same class of role (a link's,
// or one pressed) and name, its numbers and its case set aside
// (screens.mjs controlKey()); one seen only on screens visited without
// page activity, by captures that recorded none or on a site that was none
// of their page sites, is not known, and counted as such. One never
// clicked on a document's screen and on its routes', as their outlines
// show the same document, is listed once, with the screens it is on: a
// click on the document's own screen counts on its routes too, and a click
// on a route on that route and the document's screen alone. Logouts and
// targets that delete are flagged and never suggested: a logout is left
// out, and a target whose method is DELETE, or whose path deletes,
// destroys or removes, is listed as destructive; so is a button or a
// clickable anchor by its name and what it opens (Log out, Delete).

import { maskedUrl } from './mask.mjs';
import { splitScreen } from './screens.mjs';

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** A path that signs a person out. */
const LOGOUT = /(?:^|[^a-z])(?:log-?out|log_out|logoff|log-off|sign-?out|sign_out|signoff)(?:$|[^a-z])/i;
/** A path that deletes, destroys or removes. */
const DESTRUCTIVE = /(?:^|[^a-z])(?:delete|destroy|remove)(?:$|[^a-z])/i;
/** A control's name that signs a person out: Log out, Sign off, logout. */
const LOGOUT_NAME = /(?:^|[^a-z])(?:log|sign)[\s_-]?(?:out|off)(?:$|[^a-z])/i;

/** Whether `have` holds every name of `want`. */
const covers = (have, want) => want.every((name) => have.includes(name));

/** A screen's name as coverage lines name it: its path, and its route and routing query. */
export const screenName = (s) => `${s.path}${s.routing ? `?${s.routing}` : ''}`;

/**
 * The coverage of `screens` (buildScreens()'s), with the inventory's
 * endpoints (types 'all') and `captures` as buildScreens() gave them.
 */
export function buildCoverage({ screens, inventory, captures }) {
  const pageOrigins = new Set(screens.map((s) => s.origin));
  // What was visited, by template: each screen's query names, with the
  // query that routes it; each GET's names, whatever would route it.
  const visited = new Map();
  const see = (key, names, routing = undefined) => {
    if (!visited.has(key)) visited.set(key, []);
    visited.get(key).push({ names, routing });
  };
  for (const s of screens) for (const names of s.queries.length ? s.queries : [[]]) see(`${s.origin}${s.path}`, names, s.routing ?? null);
  const screenPaths = new Set(screens.map((s) => `${s.origin}${s.path}`));
  const requested = new Map();
  for (const e of inventory.endpoints) {
    const key = `${e.method} ${e.origin}${e.path}`;
    if (!requested.has(key)) requested.set(key, []);
    requested.get(key).push(e);
    if (e.method !== 'GET') continue;
    // An API call's query names; a document's are its screen's, and of a
    // frame's document or a static file none are kept: any will do.
    if (e.kind === 'api') see(`${e.origin}${e.path}`, (e.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name));
    else if (!screenPaths.has(`${e.origin}${e.path}`)) see(`${e.origin}${e.path}`, null);
  }
  // A link to a routed screen is followed by a visit of the screen of its routing value; `*`, one of many, by any.
  const followed = (origin, path, query, routing = null) =>
    (visited.get(`${origin}${path}`) ?? []).some((v) => (v.names === null || covers(v.names, query)) && (v.routing === undefined || routing === '*' || v.routing === routing));
  // A document's request never carries its fragment: its hash routes are
  // seen by navigations alone. The documents a capture recorded navigations
  // on, whose routes are known; the others visited, whose routes are not.
  const documents = new Set();
  const routesKnown = new Set();
  for (const s of screens) {
    const doc = `${s.origin}${s.path.split('#')[0]}`;
    documents.add(doc);
    if (s.navigations > 0) routesKnown.add(doc);
  }
  const routesNotKnown = new Set();
  const submitted = new Set();
  for (const s of screens) for (const sub of s.submits) submitted.add(`${sub.method} ${sub.origin}${sub.path}`);

  const neverVisited = new Map();
  const neverSubmitted = new Map();
  /** A form, a submitter or a link of screen `s` whose request was never sent: once by what it is and where it goes, with the screens it is on. */
  const unsent = (item, s, count) => {
    const key = `${item.kind}\t${item.method} ${item.origin}${item.path}\t${item.text}\t${item.form ?? ''}`;
    let have = neverSubmitted.get(key);
    if (!have) {
      have = { ...item, fields: [...item.fields], count: 0, on: new Map(), destructive: item.method === 'DELETE' || DESTRUCTIVE.test(item.path) };
      neverSubmitted.set(key, have);
    }
    have.count += count;
    have.inert &&= item.inert;
    for (const f of item.fields) if (!have.fields.includes(f)) have.fields.push(f);
    const where = screenName(s);
    const at = have.on.get(where) ?? { origin: s.origin, path: s.path, routing: s.routing, count: 0 };
    at.count += count;
    have.on.set(where, at);
  };
  const partly = new Map();
  /** A form sent without some of its fields: once by where it goes and the document it is on, its routes' screens with it. */
  const partlySent = (t, form, missing, s) => {
    const key = `${t.method} ${t.origin}${t.path}\t${form.name ?? ''}\t${s.origin}${s.path.split('#')[0]}\t${s.routing ?? ''}`;
    let have = partly.get(key);
    if (!have) {
      have = { method: t.method, origin: t.origin, path: t.path, name: form.name, fields: [], on: new Map() };
      partly.set(key, have);
    }
    for (const f of missing) if (!have.fields.includes(f)) have.fields.push(f);
    have.on.set(screenName(s), { origin: s.origin, path: s.path, routing: s.routing });
  };
  const neverClicked = new Map();
  const downloads = new Map();
  // By what a page wrote: a scheme named constructor: is a count like any other.
  const skipped = { external: new Set(), schemes: new Map(), logout: new Set() };
  const unknownControls = new Set();
  // A document's screen and its routes' are one document's: its path
  // without the route. An outline's implicit button of a route (key `any`)
  // is the clickable anchor or the button of that name the document's HTML
  // shows on another of its screens.
  const docOf = (s) => `${s.origin}${s.path.split('#')[0]}\t${s.routing ?? ''}`;
  const named = (key) => key.slice(key.indexOf(' ') + 1);
  const classes = new Map();
  for (const s of screens) {
    for (const control of s.controls) {
      if (control.key.startsWith('any ')) continue;
      const at = `${docOf(s)}\t${named(control.key)}`;
      if (classes.get(at) !== 'link') classes.set(at, control.key.slice(0, control.key.indexOf(' ')));
    }
  }
  const documentKey = (s, control) => {
    const cls = control.key.startsWith('any ') ? classes.get(`${docOf(s)}\t${named(control.key)}`) : null;
    return `${docOf(s)}\t${cls ? `${cls} ${named(control.key)}` : control.key}`;
  };
  // The controls clicked on a document's own screen: clicked on each of its routes too, whose outlines show the same document.
  const clickedOnDocument = new Set();
  for (const s of screens) if (!s.path.includes('#')) for (const control of s.controls) if (control.clicksHere > 0) clickedOnDocument.add(documentKey(s, control));

  for (const s of screens) {
    const on = { origin: s.origin, path: s.path, routing: s.routing };
    for (const link of s.links) {
      if (link.scheme) {
        skipped.schemes.set(link.scheme, (skipped.schemes.get(link.scheme) ?? 0) + 1);
        continue;
      }
      const key = `${link.method} ${link.origin}${link.path}${link.query.length ? `?${link.query.join('&')}` : ''}${link.routing ? `\t${link.routing}` : ''}`;
      if (LOGOUT.test(link.path)) {
        skipped.logout.add(key);
        continue;
      }
      if (!pageOrigins.has(link.origin) && !requested.has(`${link.method} ${link.origin}${link.path}`)) {
        skipped.external.add(key);
        continue;
      }
      if (link.method !== 'GET') {
        if (requested.has(`${link.method} ${link.origin}${link.path}`)) continue;
        unsent({ kind: 'link', method: link.method, origin: link.origin, path: link.path, via: link.via, text: link.texts[0]?.text ?? '', form: null, fields: [], inert: link.inert }, s, link.count);
        continue;
      }
      if (followed(link.origin, link.path, link.query, link.routing ?? null)) continue;
      const hash = link.path.indexOf('#');
      if (hash !== -1 && documents.has(`${link.origin}${link.path.slice(0, hash)}`) && !routesKnown.has(`${link.origin}${link.path.slice(0, hash)}`)) {
        routesNotKnown.add(key);
        continue;
      }
      const into = link.download ? downloads : neverVisited;
      let item = into.get(key);
      if (!item) {
        item = { method: 'GET', origin: link.origin, path: link.path, query: link.query, routing: link.routing ?? null, links: 0, texts: new Map(), on: new Map(), captures: 0, destructive: DESTRUCTIVE.test(link.path), inert: true };
        into.set(key, item);
      }
      // A link to one target on several screens, as a page's and its route's, is one link.
      item.links = Math.max(item.links, link.most || 1);
      item.captures = Math.max(item.captures, link.captures);
      item.inert &&= link.inert;
      for (const t of link.texts) item.texts.set(t.text, (item.texts.get(t.text) ?? 0) + t.count);
      const where = screenName(s);
      const at = item.on.get(where) ?? { ...on, count: 0 };
      at.count += link.count;
      item.on.set(where, at);
    }

    for (const form of s.forms) {
      const method = form.override ?? form.method;
      if (form.method === 'DIALOG') continue;
      const targets = [{ method, origin: form.action.origin, path: form.action.path, kind: 'form', text: form.name }];
      for (const sub of form.submitters) if (sub.action) targets.push({ method: sub.method ?? method, origin: sub.action.origin, path: sub.action.path, kind: 'submitter', text: sub.text });
      const fieldNames = form.fields.map((f) => f.name);
      for (const t of targets) {
        if (LOGOUT.test(t.path)) {
          skipped.logout.add(`${t.method} ${t.origin}${t.path}`);
          continue;
        }
        const calls = requested.get(`${t.method} ${t.origin}${t.path}`) ?? [];
        let sent = calls.length > 0;
        // A GET form is sent when a request carried one of its fields: a load of its action alone is a visit.
        if (sent && t.method === 'GET' && fieldNames.length) sent = (visited.get(`${t.origin}${t.path}`) ?? []).some(({ names }) => names === null || names.some((n) => fieldNames.includes(n)));
        if (!sent && !submitted.has(`${t.method} ${t.origin}${t.path}`)) {
          if (!pageOrigins.has(t.origin) && !calls.length) {
            skipped.external.add(`${t.method} ${t.origin}${t.path}`);
            continue;
          }
          unsent({ kind: t.kind, method: t.method, origin: t.origin, path: t.path, via: form.override ? '_method' : null, text: t.text ?? '', form: t.kind === 'submitter' ? form.name : null, fields: t.kind === 'form' ? fieldNames : [], inert: form.inert }, s, 1);
          continue;
        }
        // A form sent by script, which a submit was recorded of but no request matched, says nothing of its fields.
        if (t.kind !== 'form' || !sent) continue;
        // The fields no request of it sent: by its query's names for a GET,
        // its form or multipart fields otherwise.
        const names = new Set();
        let readable = false;
        for (const e of calls) {
          for (const p of e.parameters ?? []) if (p.in === 'query') names.add(p.name);
          for (const f of e.requestBody?.fields ?? []) names.add(f.name);
          if (t.method === 'GET' || Object.keys(e.requestBody?.kinds ?? {}).some((k) => k === 'form' || k === 'multipart')) readable = true;
        }
        if (t.method === 'GET') for (const q of visited.get(`${t.origin}${t.path}`) ?? []) for (const n of q.names ?? []) names.add(n);
        if (!readable) continue;
        const missing = fieldNames.filter((name) => !names.has(name));
        if (missing.length) partlySent(t, form, missing, s);
      }
    }

    for (const control of s.controls) {
      const key = documentKey(s, control);
      if (control.clicks > 0 || clickedOnDocument.has(key)) continue;
      // By its name and what it opens, as a link by its path: a logout is never suggested.
      const says = [control.name, ...(control.names ?? []).map((n) => n.text), control.opens ?? ''];
      if (says.some((text) => LOGOUT_NAME.test(text))) {
        skipped.logout.add(`control\t${key}`);
        continue;
      }
      if (!control.seenWithActions) {
        unknownControls.add(key);
        continue;
      }
      let item = neverClicked.get(key);
      if (!item) {
        item = { count: 0, from: {}, inert: true, destructive: false, on: new Map() };
        neverClicked.set(key, item);
      }
      item.destructive ||= says.some((text) => DESTRUCTIVE.test(text));
      // Named as the page's HTML names it, when one screen's does, and as the first screen's otherwise.
      if (!item.via || (item.via === 'outline' && control.via !== 'outline')) Object.assign(item, { role: control.role, name: control.name, via: control.via, href: control.href, opens: control.opens });
      item.count += control.count;
      item.inert &&= control.inert;
      for (const [from, n] of Object.entries(control.from ?? {})) item.from[from] = (item.from[from] ?? 0) + n;
      const where = screenName(s);
      const at = item.on.get(where) ?? { ...on, count: 0 };
      at.count += control.count;
      item.on.set(where, at);
    }
  }

  const listed = (map) =>
    [...map.values()]
      .map((item) => ({
        ...item,
        texts: [...item.texts].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).slice(0, 3).map(([text, count]) => ({ text, count })),
        on: [...item.on.values()].sort((a, b) => b.count - a.count || cmp(a.path, b.path) || cmp(a.routing ?? '', b.routing ?? '')),
      }))
      .sort((a, b) => cmp(a.origin, b.origin) || cmp(a.path, b.path) || cmp(a.query.join('&'), b.query.join('&')) || cmp(a.routing ?? '', b.routing ?? ''));
  const where = (x) => `${x.on.origin}${x.on.path}${x.on.routing ?? ''}`;
  return {
    clicksRecorded: captures.filter((c) => c.actions).length,
    captures: captures.length,
    screens: screens.length,
    neverVisited: listed(neverVisited),
    routesNotKnown: routesNotKnown.size,
    neverSubmitted: [...neverSubmitted.values()]
      .map((item) => ({ ...item, on: [...item.on.values()].sort((a, b) => b.count - a.count || cmp(a.path, b.path) || cmp(a.routing ?? '', b.routing ?? '')) }))
      .sort((a, b) => cmp(a.origin, b.origin) || cmp(a.path, b.path) || cmp(a.method, b.method) || cmp(a.kind, b.kind) || cmp(a.text, b.text) || cmp(a.form ?? '', b.form ?? '')),
    partly: [...partly.values()]
      .map((item) => ({ ...item, on: [...item.on.values()].sort((a, b) => cmp(a.path, b.path) || cmp(a.routing ?? '', b.routing ?? '')) }))
      .sort((a, b) => cmp(where({ on: a.on[0] }), where({ on: b.on[0] })) || cmp(a.path, b.path) || cmp(a.name ?? '', b.name ?? '')),
    neverClicked: [...neverClicked.values()]
      .map((item) => ({ ...item, from: Object.fromEntries(Object.entries(item.from).sort((a, b) => cmp(a[0], b[0]))), on: [...item.on.values()].sort((a, b) => cmp(a.path, b.path) || cmp(a.routing ?? '', b.routing ?? '')) }))
      .sort((a, b) => cmp(where({ on: a.on[0] }), where({ on: b.on[0] })) || cmp(a.name, b.name) || cmp(a.role ?? '', b.role ?? '')),
    controlsNotKnown: unknownControls.size,
    downloads: listed(downloads),
    skipped: { external: skipped.external.size, schemes: Object.fromEntries([...skipped.schemes].sort((a, b) => cmp(a[0], b[0]))), logout: skipped.logout.size },
  };
}

// --- resources never stored (coverage --resources) ---------------------------------

/** What `coverage --resources` says of why a resource a snapshot named was not stored, by its reason. */
export const RESOURCE_REASONS = Object.freeze({
  'before-start': 'loaded before Start',
  'body-unavailable': 'body unavailable',
  'too-large': 'too large',
  'redirect-without-target': 'a redirect without a target',
  lazy: 'a lazy image that never loaded',
  'source-map': 'a source map never fetched',
  'not-modified': 'revalidated, without its body',
  'not-kept': 'body not kept',
  'no-body': 'no body recorded',
  failed: 'failed',
  'never-requested': 'never requested',
});
/** What a fetch's state (digest.mjs fetchState()) says of a body not stored. */
const STATE_REASON = { 'too-large': 'too-large', unavailable: 'body-unavailable', 'not-modified': 'not-modified', skipped: 'not-kept', 'no-body': 'no-body', failed: 'failed' };
/** The most hops of redirects followed to what a URL led to, as the extension's resource map follows them. */
const HOPS = 5;
/** The order of what was fetched of a URL, the best first: of the project's captures, what one stored counts. */
const RANK = ['stored', 'redirect', 'too-large', 'unavailable', 'not-modified', 'skipped', 'no-body', 'failed'];

/**
 * What the screens' snapshots named, in their documents and stylesheet
 * parts, that no capture of the project stored a body for (screens.mjs
 * `references`), and the source maps their scripts and stylesheets name
 * that no capture fetched, by screen, each with why (RESOURCE_REASONS): a
 * URL fetched whose body was not kept says what became of it, through its
 * redirects; one never fetched was loaded before recording started when
 * every snapshot that named it was of a tab open then, is a lazy image
 * that never loaded when only such images named it, and else was never
 * requested. URLs are masked as a report prints them (mask.mjs
 * maskedUrl()). `inventory` is the project's of every type, whose
 * endpoints say which source maps were fetched; `captures` their digests.
 */
export function buildResourceCoverage({ screens, captures, inventory }) {
  // What the project's captures did with each URL: stored it, as a blob
  // (assets) or in its entry, or why not.
  const fetched = new Map();
  for (const capture of captures) {
    for (const digest of capture.digests ?? []) {
      // The assets by their URLs as recorded, which `netcapture snapshot` looks up; the rest, and the references, masked.
      for (const url of Object.keys(digest?.assets ?? {})) fetched.set(maskedUrl(url), { s: 'stored' });
      for (const [url, state] of Object.entries(digest?.fetched ?? {})) {
        const was = fetched.get(url);
        if (!was || RANK.indexOf(state?.s) < RANK.indexOf(was.s)) fetched.set(url, state);
      }
    }
  }
  /** Why `url` was not stored, through its redirects, or null when it was. */
  const why = (url, ref) => {
    let at = url;
    for (let hop = 0; hop <= HOPS; hop++) {
      const state = fetched.get(at);
      if (!state) return hop ? 'redirect-without-target' : ref.before ? 'before-start' : ref.lazy ? 'lazy' : 'never-requested';
      if (state.s === 'stored') return null;
      if (state.s !== 'redirect') return STATE_REASON[state.s] ?? 'no-body';
      if (!state.to) return 'redirect-without-target';
      at = state.to;
    }
    return 'redirect-without-target';
  };
  const requested = new Set(inventory.endpoints.map((e) => `${e.origin}${e.path}`));
  const out = [];
  let snapshotted = 0;
  for (const screen of screens) {
    if (screen.from?.snapshots > 0) snapshotted += 1;
    const items = [];
    for (const ref of screen.references ?? []) {
      const reason = why(ref.url, ref);
      if (reason) items.push({ url: ref.url, reason, snapshots: ref.snapshots });
    }
    for (const r of screen.resources ?? []) {
      for (const map of r.sourceMaps ?? []) {
        if (map === 'data:' || requested.has(map)) continue;
        items.push({ url: maskedUrl(map), reason: 'source-map', of: `${r.origin}${r.path}` });
      }
    }
    if (!items.length) continue;
    // One line a URL: of two the same once masked, the first.
    const seen = new Set();
    const unique = items.filter((item) => !seen.has(`${item.url} ${item.reason}`) && seen.add(`${item.url} ${item.reason}`));
    unique.sort((a, b) => cmp(a.reason, b.reason) || cmp(a.url, b.url));
    out.push({ method: screen.method, origin: screen.origin, path: screen.path, routing: screen.routing ?? null, resources: unique, ...(screen.more?.refs ? { more: screen.more.refs } : {}) });
  }
  out.sort((a, b) => cmp(a.origin, b.origin) || cmp(a.path, b.path) || cmp(a.routing ?? '', b.routing ?? '') || cmp(a.method, b.method));
  const byReason = {};
  for (const s of out) for (const r of s.resources) byReason[r.reason] = (byReason[r.reason] ?? 0) + 1;
  return { screens: screens.length, snapshotted, captures: captures.length, missing: out.reduce((n, s) => n + s.resources.length, 0), byReason: Object.fromEntries(Object.entries(byReason).sort((a, b) => cmp(a[0], b[0]))), resources: out };
}
