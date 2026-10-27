// A project's inventory: the digests of its captures (digest.mjs) merged
// into its endpoints and live channels, templated (templates.mjs), with
// their parameters, shapes, data flows, screens and evidence, as the
// `netcapture-inventory/1` document (docs/export.md, The inventory format).
// Pure: digests in, a plain JSON document out, deterministic for the same
// digests and rules.

import { ALGORITHM, apiMembers, strongerKind } from './digest.mjs';
import { leafLines, mergeNodes, newNode, observeText, schemaOf } from './shapes.mjs';
import { buildTemplates, segmentShape, shapeOf } from './templates.mjs';

export const FORMAT = 'netcapture-inventory/1';

const dict = () => Object.create(null);
const setOwn = (obj, key, value) => Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
const own = (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined);
const addCounts = (into, from) => {
  for (const [k, v] of Object.entries(from ?? {})) setOwn(into, k, (own(into, k) ?? 0) + v);
  return into;
};
const iso = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const ORIGIN_PATH = /^([a-z][a-z0-9+.-]*:\/\/[^/]+)(\/.*)?$/i;

/** An endpoint key's parts: { method, origin, path, op }. */
function splitKey(key) {
  const space = key.indexOf(' ');
  const method = key.slice(0, space);
  const rest = key.slice(space + 1);
  const opAt = rest.indexOf(' ');
  const url = opAt === -1 ? rest : rest.slice(0, opAt);
  const m = ORIGIN_PATH.exec(url);
  return { method, origin: m ? m[1] : url, path: m?.[2] ?? '/', op: opAt === -1 ? null : rest.slice(opAt + 1) };
}

/**
 * Merge `b`, an endpoint fact of a digest, into `a`, one of the inventory:
 * of the kind that says the most of both, with what each kind gave.
 */
function mergeEndpoint(a, b) {
  a.kind = strongerKind(a.kind, b.kind);
  a.calls += b.calls;
  addCounts(a.status, b.status);
  addCounts(a.type, b.type);
  addCounts(a.mime, b.mime);
  addCounts(a.req, b.req);
  addCounts(a.screens, b.screens);
  a.background += b.background;
  a.first = a.first === null ? b.first : b.first === null ? a.first : Math.min(a.first, b.first);
  a.last = a.last === null ? b.last : b.last === null ? a.last : Math.max(a.last, b.last);
  if (b.titles) addCounts((a.titles ??= dict()), b.titles);
  if (b.kind !== 'api') return;
  if (!a.responses) Object.assign(a, apiMembers());
  for (const field of ['query', 'form']) for (const [name, node] of Object.entries(b[field] ?? {})) setOwn(a[field], name, own(a[field], name) ? mergeNodes(a[field][name], node) : node);
  for (const [i, node] of Object.entries(b.path ?? {})) setOwn(a.path, i, own(a.path, i) ? mergeNodes(a.path[i], node) : node);
  for (const [name, part] of Object.entries(b.parts ?? {})) {
    const have = own(a.parts, name);
    const rep = (have?.rep ?? 0) + (part.rep ?? 0);
    setOwn(a.parts, name, have ? { n: have.n + part.n, files: have.files + part.files, ...(rep ? { rep } : {}), types: addCounts(addCounts(dict(), have.types), part.types), node: mergeNodes(have.node, part.node) } : part);
  }
  if (b.body) a.body = a.body ? mergeNodes(a.body, b.body) : b.body;
  for (const [name, h] of Object.entries(b.headers ?? {})) setOwn(a.headers, name, own(a.headers, name) ? { name: a.headers[name].name, node: mergeNodes(a.headers[name].node, h.node) } : h);
  addCounts(a.cookies, b.cookies);
  addCounts(a.auth, b.auth);
  addCounts(a.carried, b.carried);
  for (const [target, from] of Object.entries(b.flows ?? {})) setOwn(a.flows, target, addCounts(own(a.flows, target) ?? dict(), from));
  for (const [key, r] of Object.entries(b.responses ?? {})) {
    const have = own(a.responses, key);
    if (!have) setOwn(a.responses, key, { ...r, format: addCounts(dict(), r.format) });
    else {
      have.n += r.n;
      have.unseen += r.unseen;
      have.location += r.location;
      addCounts(have.format, r.format);
      have.node = have.node && r.node ? mergeNodes(have.node, r.node) : have.node ?? r.node;
    }
  }
}

/** A fresh endpoint of the inventory, as `fact`'s kind has it. */
function blankEndpoint(fact) {
  const e = { method: fact.method, origin: fact.origin, op: fact.op, via: fact.via, kind: fact.kind, calls: 0, status: dict(), type: dict(), mime: dict(), req: dict(), screens: dict(), background: 0, first: null, last: null, captures: new Set(), evidence: [], skeletons: dict() };
  if (fact.kind === 'api') Object.assign(e, apiMembers());
  return e;
}

/** The evidence of an endpoint: the first 3 (capture, n) and the last, in capture then entry order. */
function pushEvidence(list, capture, ns) {
  for (const n of ns) list.push({ capture, n });
}
const chosen = (list) => {
  const sorted = [...list].sort((a, b) => (a.capture < b.capture ? -1 : a.capture > b.capture ? 1 : a.n - b.n));
  return sorted.length <= 4 ? sorted : [...sorted.slice(0, 3), sorted.at(-1)];
};

/** File a digest fact's requests that name their page under the page's document, in `into`, as the capture's digests saw it. */
function filePages(into, fact, pages) {
  for (const [page, n] of Object.entries(fact.pagerefs ?? {})) {
    const screen = own(pages, page);
    if (screen) setOwn(into.screens, screen, (own(into.screens, screen) ?? 0) + n);
    else into.background += n;
  }
}

/** A screen's skeleton as its template: origin and path, a hash route named as paths are. */
function screenTemplate(screen, templates) {
  const hash = screen.indexOf('#');
  const base = hash === -1 ? screen : screen.slice(0, hash);
  const m = ORIGIN_PATH.exec(base);
  if (!m) return screen;
  const path = templates.get(`GET ${m[1]}${m[2] ?? '/'}`)?.path ?? buildTemplates([{ method: 'GET', origin: m[1], path: m[2] ?? '/', calls: 1 }], null).get(`GET ${m[1]}${m[2] ?? '/'}`).path;
  if (hash === -1) return `${m[1]}${path}`;
  const route = screen.slice(hash + 1);
  const bang = route.startsWith('!') ? '!' : '';
  const routePath = route.slice(bang.length);
  const named = buildTemplates([{ method: 'GET', origin: m[1], path: routePath, calls: 1 }], null).get(`GET ${m[1]}${routePath}`).path;
  return `${m[1]}${path}#${bang}${named}`;
}

/** What a param's node says, in a word or two, as the parameter list has it. */
function typeOf(node) {
  const schema = schemaOf(node);
  return { types: Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [], format: schema.format ?? null, enum: schema.enum ?? null };
}

/** A flow source's key, as the inventory names it: method, origin, template and operation; status; where in the response. */
function sourceOf(source, templates) {
  const [key, status, at] = source.split('\t');
  const parts = splitKey(key);
  const template = templates.get(`${parts.method} ${parts.origin}${parts.path}`);
  return { method: parts.method, origin: parts.origin, path: template?.path ?? parts.path, operation: parts.op, status: Number(status), at };
}

/** The flows into one target of an endpoint, most frequent first, sources templated and merged. */
function flowsInto(e, target, templates) {
  const merged = new Map();
  for (const [source, count] of Object.entries(own(e.flows, target) ?? {})) {
    const from = sourceOf(source, templates);
    const key = JSON.stringify(from);
    merged.set(key, { from, count: (merged.get(key)?.count ?? 0) + count });
  }
  const of = own(e.carried, target) ?? 0;
  return [...merged.values()].sort((a, b) => b.count - a.count || (JSON.stringify(a.from) < JSON.stringify(b.from) ? -1 : 1)).map((f) => ({ ...f, of }));
}

/**
 * The inventory of a project, which leaves the digests it is given as they
 * are: `captures` holds each capture's { id,
 * startedAt, endedAt, status, entries, digests }, its digests in seq order;
 * `rules` the --rules; `types` 'api' for API endpoints only, 'all' for
 * documents and static files too; `origin` limits it to one origin, as a
 * host or an origin. Returns { inventory, templates }: the
 * netcapture-inventory/1 document, and the template each skeleton key was
 * given, for the notes of what changed since the last run.
 */
export function buildInventory({ project, captures, rules, types = 'api', origin = null, version = null }) {
  const endpoints = new Map();
  const channels = new Map();
  let requests = 0;
  const sorted = [...captures].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const capture of sorted) {
    const pages = dict();
    for (const digest of capture.digests) for (const [page, screen] of Object.entries(digest.pages ?? {})) if (!own(pages, page)) setOwn(pages, page, screen);
    for (const digest of capture.digests) {
      requests += digest.entries;
      for (const [key, fact] of Object.entries(digest.endpoints ?? {})) {
        if (rules?.ignores(fact.origin)) continue;
        let e = endpoints.get(key);
        if (!e) {
          e = blankEndpoint(fact);
          e.skeleton = fact.skeleton;
          endpoints.set(key, e);
        }
        mergeEndpoint(e, fact);
        filePages(e, fact, pages);
        e.captures.add(capture.id);
        pushEvidence(e.evidence, capture.id, fact.evidence);
        setOwn(e.skeletons, fact.skeleton, (own(e.skeletons, fact.skeleton) ?? 0) + fact.calls);
      }
      for (const [key, fact] of Object.entries(digest.channels ?? {})) {
        if (rules?.ignores(fact.origin)) continue;
        let c = channels.get(key);
        if (!c) {
          c = { kind: fact.kind, origin: fact.origin, skeleton: fact.skeleton, opened: 0, captures: new Set(), screens: dict(), background: 0, query: dict(), messages: dict(), evidence: [], first: null, last: null, ids: new Map() };
          channels.set(key, c);
        }
        // Each channel once, where it was opened from: its handshake's
        // seq and its segments' all name it.
        const ids = c.ids.get(capture.id) ?? new Set();
        for (const [id, where] of Object.entries(fact.opens ?? {})) {
          if (ids.has(id)) continue;
          ids.add(id);
          const screen = where?.screen ?? (where?.page ? own(pages, where.page) : null);
          if (screen) setOwn(c.screens, screen, (own(c.screens, screen) ?? 0) + 1);
          else c.background += 1;
        }
        c.ids.set(capture.id, ids);
        c.captures.add(capture.id);
        addCounts(c.query, fact.query);
        pushEvidence(c.evidence, capture.id, fact.evidence);
        c.first = c.first === null ? fact.first : fact.first === null ? c.first : Math.min(c.first, fact.first);
        c.last = c.last === null ? fact.last : fact.last === null ? c.last : Math.max(c.last, fact.last);
        for (const [mk, m] of Object.entries(fact.messages)) {
          const have = own(c.messages, mk);
          if (!have) setOwn(c.messages, mk, { ...m, samples: [...m.samples] });
          else {
            have.n += m.n;
            have.node = have.node && m.node ? mergeNodes(have.node, m.node) : have.node ?? m.node;
            for (const s of m.samples) if (have.samples.length < 2 && !have.samples.includes(s)) have.samples.push(s);
            have.first = have.first === null ? m.first : m.first === null ? have.first : Math.min(have.first, m.first);
            have.last = have.last === null ? m.last : m.last === null ? have.last : Math.max(have.last, m.last);
          }
        }
      }
    }
  }

  // Templates over every endpoint's skeleton, documents and static files
  // included, so that a screen is named as its document is.
  const items = [];
  for (const e of endpoints.values()) {
    const ok = [...Object.values(e.responses ?? {})].filter((r) => r.status >= 200 && r.status < 300 && r.node);
    let keys = null;
    for (const r of ok) for (const k of keysOf(r.node)) (keys ??= new Set()).add(k);
    const tails = Object.keys(e.titles ?? {});
    items.push({ method: e.method, origin: e.origin, path: e.skeleton, calls: e.calls, keys, titleTail: tails.length === 1 ? tails[0] : null });
  }
  const unique = new Map(items.map((i) => [`${i.method} ${i.origin}${i.path}`, i]));
  const templates = buildTemplates([...unique.values()], rules);
  const channelTemplates = buildTemplates(
    [...channels.values()].map((c) => ({ method: c.kind, origin: c.origin, path: c.skeleton, calls: 1 })),
    null,
  );

  // Endpoints by template: those whose skeletons became one template merge.
  const final = new Map();
  for (const e of endpoints.values()) {
    const template = templates.get(`${e.method} ${e.origin}${e.skeleton}`);
    const finalKey = `${e.method} ${e.origin}${template.path}${e.op ? ` ${e.op}` : ''}`;
    let f = final.get(finalKey);
    if (!f) {
      f = { ...blankEndpoint(e), templatePath: template.path, template, skeleton: e.skeleton };
      final.set(finalKey, f);
    }
    mergeEndpoint(f, e);
    for (const c of e.captures) f.captures.add(c);
    f.evidence.push(...e.evidence);
    // A parameter's values are the skeleton's placeholders', which
    // mergeEndpoint() merged, or for a literal that siblings or a rule made
    // one, the literal itself.
    if (e.kind === 'api') {
      const segments = e.skeleton.split('/').slice(1);
      for (const param of template.params) {
        const segment = segments[param.index];
        if (segment === undefined || shapeOf(segment)) continue;
        let value = segment;
        try {
          value = decodeURIComponent(segment);
        } catch {
          /* kept as written */
        }
        // A token is masked whatever the parameter is called.
        const node = observeText(newNode(), value, segmentShape(value) === 'token' ? 'token' : param.name);
        const at = String(param.index);
        setOwn(f.path, at, own(f.path, at) ? mergeNodes(f.path[at], node) : node);
      }
    }
  }

  const wanted = (e) => (types === 'all' || e.kind === 'api') && (!origin || matchesOrigin(e.origin, origin));
  // An endpoint that was loaded as a document has titles, whatever else it was.
  const pageOrigins = new Set([...final.values()].filter((e) => e.titles).map((e) => e.origin));
  const counts = { values: 0, siblings: 0, rules: 0 };
  const out = [];
  for (const e of [...final.values()].sort(byEndpoint)) {
    if (!wanted(e)) continue;
    if (e.template.params.length && e.kind === 'api') {
      const sources = new Set(e.template.params.map((p) => p.source));
      counts[sources.has('rules') ? 'rules' : sources.has('siblings') ? 'siblings' : 'values'] += 1;
    }
    out.push(endpointJson(e, templates));
  }
  const originsSeen = new Map();
  for (const e of final.values()) {
    if (origin && !matchesOrigin(e.origin, origin)) continue;
    const o = originsSeen.get(e.origin) ?? { origin: e.origin, servesPages: pageOrigins.has(e.origin), api: 0, other: 0 };
    if (e.kind === 'api') o.api += 1;
    else o.other += 1;
    originsSeen.set(e.origin, o);
  }

  const channelList = [...channels.values()]
    .filter((c) => !origin || matchesOrigin(c.origin, origin))
    .map((c) => channelJson(c, channelTemplates, templates))
    .sort((a, b) => cmp(a.origin, b.origin) || cmp(a.path, b.path) || cmp(a.kind, b.kind));

  const inventory = {
    format: FORMAT,
    generator: { name: 'netcapture', version, algorithm: ALGORITHM },
    project,
    captures: sorted.map((c) => ({ id: c.id, startedAt: c.startedAt ?? null, endedAt: c.endedAt ?? null, status: c.status ?? null, entries: c.digests.reduce((n, d) => n + d.entries, 0) })),
    requests,
    templates: counts,
    origins: [...originsSeen.values()].sort((a, b) => cmp(a.origin, b.origin)),
    endpoints: out,
    channels: channelList,
    capturesWithChannels: new Set([...channels.values()].filter((c) => !origin || matchesOrigin(c.origin, origin)).flatMap((c) => [...c.captures])).size,
  };
  const skeletonTemplates = {};
  for (const [key, template] of templates) skeletonTemplates[key] = template.path;
  return { inventory, templates: skeletonTemplates };
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byEndpoint = (a, b) => cmp(a.origin, b.origin) || cmp(a.templatePath, b.templatePath) || cmp(a.method, b.method) || cmp(a.op ?? '', b.op ?? '');

/** Whether an origin is the one --origin names: a host, or an origin. */
export function matchesOrigin(o, wanted) {
  if (/:\/\//.test(wanted)) return o === wanted.replace(/\/+$/, '');
  try {
    const url = new URL(o);
    return url.host === wanted || url.hostname === wanted;
  } catch {
    return false;
  }
}

/** The member paths of a node's JSON, for siblings' agreement. */
function keysOf(node) {
  const out = [];
  const walk = (n, path, depth) => {
    if (!n?.p || depth > 2) return;
    for (const key of Object.keys(n.p)) {
      out.push(`${path}.${key}`);
      walk(n.p[key], `${path}.${key}`, depth + 1);
    }
  };
  walk(node, '$', 1);
  return out;
}

/** Screens as a list, most calls first, each templated. */
function screensOf(counts, templates) {
  const merged = new Map();
  for (const [screen, n] of Object.entries(counts)) {
    const named = screenTemplate(screen, templates);
    merged.set(named, (merged.get(named) ?? 0) + n);
  }
  return [...merged].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])).map(([screen, calls]) => ({ screen, calls }));
}

const sortedCounts = (counts) => Object.fromEntries(Object.entries(counts).sort((a, b) => cmp(a[0], b[0])));

/** A parameter of a query, a form or a header, as the inventory lists it. */
function paramJson(where, name, node, calls, flows, extra = {}) {
  const { types, format, enum: values } = typeOf(node);
  return {
    in: where,
    name,
    types,
    format,
    ...(values ? { enum: values } : {}),
    seen: node.n - (node.rep ?? 0),
    of: calls,
    ...(node.rep ? { repeated: true } : {}),
    distinct: Array.isArray(node.v) ? node.v.length : null,
    examples: node.ex ?? [],
    flows,
    ...extra,
  };
}

function endpointJson(e, templates) {
  const json = {
    method: e.method,
    origin: e.origin,
    path: e.templatePath,
    operation: e.op ?? null,
    via: e.via ?? null,
    kind: e.kind,
    calls: e.calls,
    captures: e.captures.size,
    statuses: sortedCounts(e.status),
    types: sortedCounts(e.type),
    mimes: sortedCounts(e.mime),
    template: { source: e.template.params.length ? (e.template.params.some((p) => p.source === 'rules') ? 'rules' : e.template.params.some((p) => p.source === 'siblings') ? 'siblings' : 'values') : 'literal', params: e.template.params.map((p) => ({ name: p.name, index: p.index, shapes: p.shapes, source: p.source })) },
    screens: screensOf(e.screens, templates),
    background: e.background,
    firstSeen: iso(e.first),
    lastSeen: iso(e.last),
    evidence: chosen(e.evidence),
  };
  if (e.kind === 'document') json.titleTails = sortedCounts(e.titles ?? {});
  if (e.kind !== 'api') return json;
  const parameters = [];
  for (const param of e.template.params) {
    const node = own(e.path, String(param.index)) ?? newNode();
    const { types, format } = typeOf(node);
    parameters.push({ in: 'path', name: param.name, types: types.length ? types : ['string'], format, seen: e.calls, of: e.calls, distinct: Array.isArray(node.v) ? node.v.length : null, examples: node.ex ?? [], flows: flowsInto(e, `path:${param.index}`, templates) });
  }
  for (const name of Object.keys(e.query).sort()) parameters.push(paramJson('query', name, e.query[name], e.calls, flowsInto(e, `query:${name}`, templates)));
  for (const name of Object.keys(e.headers).sort()) parameters.push(paramJson('header', e.headers[name].name, e.headers[name].node, e.calls, flowsInto(e, `header:${name}`, templates)));
  for (const name of Object.keys(e.cookies).sort()) parameters.push({ in: 'cookie', name, seen: e.cookies[name], of: e.calls, flows: flowsInto(e, `cookie:${name}`, templates) });
  json.parameters = parameters;
  const fields = [];
  for (const name of Object.keys(e.form).sort()) fields.push(paramJson('form', name, e.form[name], e.calls, flowsInto(e, `form:${name}`, templates)));
  for (const name of Object.keys(e.parts).sort()) {
    const part = e.parts[name];
    const types = Object.keys(part.types).sort();
    fields.push(part.files ? { in: 'part', name, file: true, seen: part.n, of: e.calls, ...(part.rep ? { repeated: true } : {}), contentTypes: types, flows: [] } : paramJson('part', name, part.node, e.calls, flowsInto(e, `part:${name}`, templates)));
  }
  const bodyFlows = [];
  for (const target of Object.keys(e.flows).sort()) {
    if (!target.startsWith('body:')) continue;
    for (const flow of flowsInto(e, target, templates)) bodyFlows.push({ at: target.slice(5), ...flow });
  }
  json.requestBody = {
    kinds: sortedCounts(e.req),
    schema: e.body ? schemaOf(e.body, { examples: true }) : null,
    leaves: e.body ? leafLines(e.body) : [],
    fields,
    flows: bodyFlows,
  };
  json.auth = sortedCounts(e.auth);
  json.responses = Object.values(e.responses)
    .sort((a, b) => a.status - b.status || cmp(a.mime, b.mime))
    .map((r) => ({ status: r.status, mime: r.mime, count: r.n, bodiesNotSeen: r.unseen, location: r.location, formats: sortedCounts(r.format), schema: r.node ? schemaOf(r.node, { examples: true }) : null, leaves: r.node ? leafLines(r.node) : [] }));
  return json;
}

function channelJson(c, channelTemplates, templates) {
  const template = channelTemplates.get(`${c.kind} ${c.origin}${c.skeleton}`);
  let opened = 0;
  for (const ids of c.ids.values()) opened += ids.size;
  return {
    kind: c.kind,
    origin: c.origin,
    path: template?.path ?? c.skeleton,
    opened,
    captures: c.captures.size,
    query: Object.keys(c.query).sort(),
    screens: screensOf(c.screens, templates),
    background: c.background,
    firstSeen: iso(c.first),
    lastSeen: iso(c.last),
    messages: Object.values(c.messages)
      .sort((a, b) => cmp(a.dir, b.dir) || b.n - a.n || cmp(a.disc, b.disc))
      .map((m) => ({ direction: m.dir, discriminator: m.disc, count: m.n, firstSeen: iso(m.first), lastSeen: iso(m.last), schema: m.node ? schemaOf(m.node, { examples: true }) : null, leaves: m.node ? leafLines(m.node) : [], samples: m.samples })),
    evidence: chosen(c.evidence),
  };
}

/**
 * The inventory as text with its keys sorted, every object's, so that the
 * same inventory is always the same bytes.
 */
export function canonicalJson(value, indent = 2) {
  const sortKeys = (v) => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === 'object') {
      const out = {};
      for (const key of Object.keys(v).sort()) Object.defineProperty(out, key, { value: sortKeys(v[key]), enumerable: true, writable: true, configurable: true });
      return out;
    }
    return v;
  };
  return JSON.stringify(sortKeys(value), null, indent);
}

/**
 * The templates that changed since the last run, a literal path that is now
 * a parameter's: [{ method, origin, was, now }], for text.mjs to print.
 */
export function templateNotes(before, after) {
  const notes = [];
  for (const [key, was] of Object.entries(before ?? {})) {
    const now = own(after, key);
    if (typeof now !== 'string' || typeof was !== 'string' || now === was) continue;
    const { method, origin } = splitKey(key);
    if (!/\{/.test(was) && /\{/.test(now)) notes.push({ method, origin, was, now });
  }
  return notes.sort((a, b) => cmp(a.origin, b.origin) || cmp(a.was, b.was) || cmp(a.method, b.method));
}
