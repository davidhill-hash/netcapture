// Path templating: which segments of a URL's path are parameters, and what
// they are called (docs/export.md, Path templates). Pure.
//
// Three layers, as the design's section 12.4 sets out:
//
//   1. Value shape, when a chunk is digested (skeletonOf()): a segment that
//      is surely a value (an integer, a UUID of any version, a ULID, an
//      ObjectId, hex of 16 or more mixing digits and letters, an ISO date or
//      date-time, a prefixed id such as INV-00123 or cus_..., a token of 20
//      or more mixing letters and digits, and what the masker takes for a
//      token whatever its name: a JWT, base64 with its padding or + and /)
//      is replaced by a placeholder, as `{:integer}`, so that a magic link's
//      token is never part of a key. URLs percent-encode braces in a path, so a placeholder
//      cannot be a segment a request had. An integer of more than 15 digits
//      is `int64`, a string. A hashed asset's name, as app.3f9a1c2e.js, is
//      an `asset`, never a parameter of an API.
//   2. Sibling evidence, when digests are merged (buildTemplates()): three
//      or more literal segments in the same place of paths that otherwise
//      agree become one parameter when two thirds of them look like values,
//      none is reserved (new, edit, search, ...), and their responses agree:
//      the keys of their JSON have a Jaccard similarity of at least 0.6, or
//      the titles of their documents end alike.
//   3. Rules (rules.mjs): `path` templates name what they match; `literal`
//      keeps a path as it is, when it is digested and when it is merged: no
//      value shape, sibling or path rule makes it a template, and it counts
//      as no sibling of the paths around it.
//
// A template that differs from another only in the shapes of its
// parameters merges with it, the parameter taking both types, as
// /posts/{id} and /posts/{slug}. A literal path never merges with a
// template: /posts/new stays /posts/new beside /posts/{postId}. Templates
// are made per method, and a path's parameters named once for them all.
//
// Parameters are named after the segment before them, in the singular, with
// Id for an identifier (`{orderId}`), and otherwise `{slug}`, `{date}` or
// `{token}`; a name used twice in a path is numbered (`{id}`, `{id2}`).

import { looksLikeToken, maskedValue } from './mask.mjs';
import { ruleMatchesPath } from './rules.mjs';

const INTEGER = /^\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const HEX = /^[0-9a-f]{16,}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const PREFIXED = /^[A-Za-z]{2,10}[-_]([A-Za-z0-9]{4,})$/;
const TOKEN_CHARS = /^[A-Za-z0-9_-]{20,}$/;
const ASSET = /^(?:[\w-]+[.-])?(?=[0-9a-f]*\d)[0-9a-f]{8,}(?:\.[\w-]+)*\.[a-z0-9]{1,8}$/i;

/** The shapes that are identifiers, named `{<parent>Id}`. */
const ID_SHAPES = new Set(['integer', 'int64', 'uuid', 'ulid', 'objectid', 'hex', 'prefixed']);
/** Literal segments that never become parameters. */
export const RESERVED = Object.freeze(['new', 'edit', 'create', 'search', 'settings', 'export', 'me', 'all', 'count', 'bulk', 'api']);
const RESERVED_SET = new Set(RESERVED);
const VERSION = /^v\d+$/i;

/** A segment percent-decoded, or as written when it does not decode. */
function decoded(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * What a path segment surely is, by its shape: one of integer, int64, uuid,
 * ulid, objectid, hex, date, date-time, prefixed, token, or asset for a
 * hashed file name; null for a segment that may be a word.
 */
export function segmentShape(raw) {
  const segment = decoded(String(raw ?? ''));
  if (!segment) return null;
  if (ASSET.test(segment) && /\./.test(segment)) return 'asset';
  if (INTEGER.test(segment)) return segment.length > 15 ? 'int64' : 'integer';
  if (UUID.test(segment)) return 'uuid';
  if (ULID.test(segment) && /\d/.test(segment) && /[A-Z]/.test(segment)) return 'ulid';
  if (OBJECT_ID.test(segment)) return 'objectid';
  if (HEX.test(segment) && /\d/.test(segment) && /[a-f]/i.test(segment)) return 'hex';
  if (DATE.test(segment)) return 'date';
  if (DATE_TIME.test(segment)) return 'date-time';
  const prefixed = PREFIXED.exec(segment);
  if (prefixed && /\d/.test(prefixed[1])) return 'prefixed';
  if (TOKEN_CHARS.test(segment)) {
    const lower = /[a-z]/.test(segment);
    const upper = /[A-Z]/.test(segment);
    const digits = (segment.match(/\d/g) ?? []).length;
    if ((lower && upper && digits) || ((lower || upper) && digits >= 4 && !/[-_]/.test(segment))) return 'token';
  }
  if (looksLikeToken(segment)) return 'token';
  return null;
}

/** `{:shape}`, the placeholder of a segment the value shape made a parameter. */
const placeholder = (shape) => `{:${shape}}`;
const PLACEHOLDER = /^\{:([a-z0-9-]+)\}$/;
/** The shape a placeholder stands for, or null for a literal segment. */
export const shapeOf = (segment) => PLACEHOLDER.exec(segment)?.[1] ?? null;

/** A path's segments made a skeleton: those the value shape is sure of replaced, unless a literal rule matches. */
function skeletonPath(pathname, keep) {
  if (keep) return pathname;
  return pathname
    .split('/')
    .map((segment, i) => {
      if (!i) return segment;
      const shape = segmentShape(segment);
      return shape && shape !== 'asset' ? placeholder(shape) : segment;
    })
    .join('/');
}

/**
 * The skeleton of an http(s) or ws(s) URL: { origin, path }, the path's
 * segments that a value's shape makes sure of replaced by placeholders, the
 * query and fragment left out. Null for a URL of another scheme, or none.
 * With `rules`, a path a literal rule names for `method` is kept as it is.
 */
export function skeletonOf(url, { rules = null, method = null } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/^(?:https?|wss?):$/.test(parsed.protocol)) return null;
  const keep = rules?.literal.some((rule) => ruleMatchesPath(rule, method, parsed.origin, parsed.pathname)) ?? false;
  return { origin: parsed.origin, path: skeletonPath(parsed.pathname, keep) };
}

/**
 * The skeleton of a document's URL as a screen: its origin and path, and a
 * hash route (a fragment that begins with / or !/) templated as a path.
 * Other fragments are anchors in the page, and the query is left out.
 */
export function screenSkeleton(url, options) {
  const base = skeletonOf(url, options);
  if (!base) return null;
  const hash = /#(!?\/[^#]*)$/.exec(String(url))?.[1];
  if (!hash) return `${base.origin}${base.path}`;
  const bang = hash.startsWith('!') ? '!' : '';
  const route = hash.slice(bang.length).split('?')[0];
  return `${base.origin}${base.path}#${bang}${skeletonPath(route, false)}`;
}

const IRREGULAR = new Map([
  ['people', 'person'],
  ['children', 'child'],
  ['men', 'man'],
  ['women', 'woman'],
  ['news', 'news'],
  ['series', 'series'],
  ['species', 'species'],
  ['data', 'data'],
]);

/** A path segment as the singular of a camelCase name: orders → order, line-items → lineItem. */
export function singular(segment) {
  const words = decoded(String(segment))
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  if (!words.length) return '';
  const last = words.length - 1;
  const word = words[last];
  let one = word;
  if (IRREGULAR.has(word)) one = IRREGULAR.get(word);
  else if (/[^aeiou]ies$/.test(word)) one = `${word.slice(0, -3)}y`;
  else if (/(?:ss|us|is)$/.test(word)) one = word;
  else if (/(?:sses|xes|ches|shes|zzes)$/.test(word)) one = word.slice(0, -2);
  else if (/[^s]s$/.test(word)) one = word.slice(0, -1);
  words[last] = one;
  return words.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join('');
}

/** A literal segment that looks like a value rather than a word: digits, separators within it, mixed case, or length. */
function valueLike(segment) {
  const text = decoded(segment);
  return /\d/.test(text) || /[A-Za-z0-9][-_.~][A-Za-z0-9]/.test(text) || (/[a-z]/.test(text) && /[A-Z]/.test(text)) || text.length >= 12;
}

/** The end of a document's title, after its last separator, which names the site, as "Shop" in "Order 1001 – Shop"; null without one. */
export function tailOf(title) {
  const parts = String(title).split(/\s[–—|·:-]\s/);
  if (parts.length < 2) return null;
  const tail = parts.at(-1).trim();
  return tail && tail.length <= 40 ? maskedValue('title', '', tail).value : null;
}

/** The Jaccard similarity of two sets. */
function jaccard(a, b) {
  let both = 0;
  for (const key of a) if (b.has(key)) both += 1;
  const either = a.size + b.size - both;
  return either ? both / either : 0;
}

/** Whether the responses of sibling requests agree: their JSON keys, or their documents' titles. */
function agree(members) {
  const keyed = members.filter((m) => m.keys?.size);
  if (keyed.length === members.length) {
    let total = 0;
    let pairs = 0;
    for (let i = 0; i < keyed.length; i++) {
      for (let j = i + 1; j < keyed.length; j++) {
        total += jaccard(keyed[i].keys, keyed[j].keys);
        pairs += 1;
      }
    }
    return pairs > 0 && total / pairs >= 0.6;
  }
  const titled = members.filter((m) => m.titleTail);
  return titled.length === members.length && new Set(titled.map((m) => m.titleTail)).size === 1;
}

/** Name the parameters of `segments`, a template's, at `params` (their indices and shapes). */
function named(segments, params) {
  const used = new Map();
  return params.map((param) => {
    let base;
    const shapes = param.shapes;
    if (param.ruleName) base = param.ruleName;
    else if (shapes.some((s) => ID_SHAPES.has(s))) {
      const parent = param.index > 0 ? segments[param.index - 1] : '';
      const word = parent && !shapeOf(parent) && !/^\{/.test(parent) && !VERSION.test(parent) ? singular(parent) : '';
      base = word ? `${word}Id` : 'id';
    } else if (shapes.every((s) => s === 'date' || s === 'date-time')) base = 'date';
    else if (shapes.every((s) => s === 'token')) base = 'token';
    else base = 'slug';
    const count = (used.get(base) ?? 0) + 1;
    used.set(base, count);
    return { ...param, name: count > 1 ? `${base}${count}` : base };
  });
}

/**
 * The templates of a project's requests. `list` holds one item per skeleton,
 * { method, origin, path, calls, keys, titleTail }: its method, origin and
 * skeleton path, how often it was called, the keys of its JSON responses (a
 * Set, or null) and the end of its documents' titles (or null). Returns a
 * Map from `${method} ${origin}${path}` to { path, params }, the template's
 * path, as `/api/orders/{orderId}`, and its parameters, each { name, index,
 * shapes, source }: `index` its place among the path's segments after the
 * first slash, from 0; `shapes` what its values were (integer, slug, ...);
 * `source` the layer that made it one: values, siblings or rules.
 */
export function buildTemplates(list, rules) {
  // Each skeleton, with its segments as they become a template: a literal,
  // or a placeholder whose shapes and layer are known.
  const items = list.map((item) => ({
    ...item,
    key: `${item.method} ${item.origin}${item.path}`,
    segments: item.path.split('/'),
    rule: null,
    literal: false,
  }));

  // Layer 3 first: a literal rule keeps its paths as they are, and a path
  // rule decides the others; neither's paths take part in the rest.
  for (const item of items) {
    if (rules?.literal.some((r) => ruleMatchesPath(r, item.method, item.origin, item.path))) {
      item.literal = true;
      continue;
    }
    const rule = rules?.path.find((r) => ruleMatchesPath(r, item.method, item.origin, item.path));
    if (!rule) continue;
    item.rule = rule;
  }

  // Layer 2: siblings, repeated until nothing more merges, as a merge in one
  // place can make siblings of paths in another.
  for (let changed = true; changed; ) {
    changed = false;
    const groups = new Map();
    for (const item of items) {
      if (item.rule || item.literal) continue;
      item.segments.forEach((segment, i) => {
        if (!i || shapeOf(segment) || segment.startsWith('{:') || !segment) return;
        const around = [...item.segments];
        around[i] = '*';
        const key = `${item.method} ${item.origin} ${i} ${around.join('/')}`;
        if (!groups.has(key)) groups.set(key, { index: i, members: [] });
        groups.get(key).members.push(item);
      });
    }
    for (const { index, members } of groups.values()) {
      const candidates = members.filter((m) => !RESERVED_SET.has(decoded(m.segments[index]).toLowerCase()) && !VERSION.test(m.segments[index]) && segmentShape(m.segments[index]) !== 'asset');
      const literals = new Set(candidates.map((m) => m.segments[index]));
      if (literals.size < 3) continue;
      if ([...literals].filter(valueLike).length * 3 < literals.size * 2) continue;
      if (!agree(candidates)) continue;
      for (const m of candidates) m.segments[index] = '{:slug}';
      for (const m of candidates) (m.siblings ??= new Set()).add(index);
      changed = true;
    }
  }

  // Templates: the same path once every placeholder is alike, for merging
  // shapes. A literal path never merges with a template.
  const out = new Map();
  const byShape = new Map();
  for (const item of items) {
    if (item.rule || item.literal) continue;
    const loose = item.segments.map((s) => (shapeOf(s) ? '{}' : s)).join('/');
    const key = `${item.method} ${item.origin} ${loose}`;
    if (!byShape.has(key)) byShape.set(key, []);
    byShape.get(key).push(item);
  }
  for (const group of byShape.values()) {
    const [first] = group;
    const params = [];
    first.segments.forEach((segment, i) => {
      if (!shapeOf(segment)) return;
      const shapes = [...new Set(group.map((m) => shapeOf(m.segments[i])))].sort();
      const source = group.some((m) => m.siblings?.has(i)) ? 'siblings' : 'values';
      params.push({ index: i - 1, shapes, source });
    });
    const names = named(first.segments.slice(1), params);
    const path = first.segments.map((segment, i) => {
      const param = names.find((p) => p.index === i - 1);
      return param ? `{${param.name}}` : segment;
    });
    const template = { path: path.join('/'), params: names.map(({ name, index, shapes, source }) => ({ name, index, shapes, source })) };
    for (const m of group) out.set(m.key, template);
  }
  for (const item of items) {
    if (item.literal) out.set(item.key, { path: item.path, params: [] });
    if (!item.rule) continue;
    const params = [];
    item.rule.segments.forEach((segment, i) => {
      if (!/^\{/.test(segment)) return;
      params.push({ name: segment.slice(1, -1), index: i, shapes: [shapeOf(item.segments[i + 1]) ?? 'string'], source: 'rules' });
    });
    out.set(item.key, { path: item.rule.path, params });
  }
  oneNamePerPath(items, out);
  return out;
}

/**
 * Templates are made per method, but a path's parameters are one whatever
 * the method: /reports/{date} of a GET and /reports/{reportId} of a DELETE
 * are named once, by a rule when one names them, else by the shapes of
 * them all (OpenAPI forbids two such paths, as identical). `out` is
 * changed in place.
 */
function oneNamePerPath(items, out) {
  const byPath = new Map();
  for (const item of items) {
    const template = out.get(item.key);
    if (!template.params.length) continue;
    const key = `${item.origin} ${template.path.replace(/\{[^}]*\}/g, '{}')}`;
    if (!byPath.has(key)) byPath.set(key, new Set());
    byPath.get(key).add(template);
  }
  const namesOf = (template) => template.params.map((p) => p.name).join('/');
  for (const set of byPath.values()) {
    const templates = [...set].sort((a, b) => (namesOf(a) < namesOf(b) ? -1 : namesOf(a) > namesOf(b) ? 1 : 0));
    if (new Set(templates.map(namesOf)).size < 2) continue;
    const [first] = templates;
    const ruled = templates.find((t) => t.params.some((p) => p.source === 'rules'));
    const names = ruled
      ? ruled.params.map((p) => p.name)
      : named(
          first.path.split('/').slice(1),
          first.params.map((p, k) => ({ ...p, shapes: [...new Set(templates.flatMap((t) => t.params[k].shapes))].sort() })),
        ).map((p) => p.name);
    for (const template of templates) {
      const segments = template.path.split('/');
      template.params = template.params.map((p, k) => {
        segments[p.index + 1] = `{${names[k]}}`;
        return { ...p, name: names[k] };
      });
      template.path = segments.join('/');
    }
  }
}

const ORIGIN_PATH = /^([a-z][a-z0-9+.-]*:\/\/[^/]+)(\/.*)?$/i;

/** A path of `origin` named by the shapes of its values alone, as a path no request of the project had is. */
export function pathTemplate(origin, path, method = 'GET') {
  return buildTemplates([{ method, origin, path, calls: 1 }], null).get(`${method} ${origin}${path}`).path;
}

/**
 * A screen's skeleton (screenSkeleton()) as its template: origin and path,
 * a hash route named as paths are. `templates` is the Map buildTemplates()
 * made, or the object of template paths merge.mjs's buildInventory()
 * returns, by skeleton key; a path neither has is named by its value shapes
 * alone.
 */
export function screenTemplate(screen, templates) {
  const hash = screen.indexOf('#');
  const base = hash === -1 ? screen : screen.slice(0, hash);
  const m = ORIGIN_PATH.exec(base);
  if (!m) return screen;
  const key = `GET ${m[1]}${m[2] ?? '/'}`;
  const known = templates instanceof Map ? templates.get(key)?.path : templates && Object.hasOwn(templates, key) ? templates[key] : undefined;
  const path = known ?? pathTemplate(m[1], m[2] ?? '/');
  if (hash === -1) return `${m[1]}${path}`;
  const route = screen.slice(hash + 1);
  const bang = route.startsWith('!') ? '!' : '';
  return `${m[1]}${path}#${bang}${pathTemplate(m[1], route.slice(bang.length))}`;
}
