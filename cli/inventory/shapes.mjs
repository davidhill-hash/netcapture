// JSON shapes: what the bodies of an endpoint, the values of a parameter
// and the messages of a channel look like, merged from every one observed,
// with how often each member was there (docs/export.md, Shapes). Pure.
//
// A shape is a node, plain JSON so that a digest can be cached:
//
//   n    how many values were observed here, null included
//   t    how many of each type: s string, i integer, f other number,
//        b boolean, z null, o object, a array
//   fm   how many strings (or integers) had a format: date-time, date,
//        uuid, email, uri, int64
//   p    an object's members, each a node; po how many objects were read
//        for them, pm true when one had more than 200 and the rest were
//        passed over
//   m    a map's values, one node, for objects whose keys are values
//        (numeric, uuid or hex, or 20 or more of one shape); mc how many
//   x    array items told apart by a tag: { key, of: { value: node } }
//   i    an array's items, one node; al the shortest and longest array
//   v    up to 16 distinct short strings seen (masked never), or null once
//        there were more: what an enum is read from
//   ex   up to 3 examples, masked (mask.mjs) and clipped to 80 characters
//   dx   true when what was below LIMITS.depth was not read
//   rep  how many of the values were repeats, a query name or a form field
//        sent again in the same call (digest.mjs): n - rep calls sent it
//
// "Required" is present in every object observed. An enum follows
// quicktype's rule: at least 10 values and fewer distinct than their
// square root. Members are kept in objects with no prototype, so that keys
// such as __proto__ are data.

import { maskedValue } from './mask.mjs';

/** What is read of a body, and kept of its values. */
export const LIMITS = Object.freeze({ depth: 12, properties: 200, items: 1000, bodyChars: 5_000_000, values: 16, valueChars: 40, examples: 3, exampleChars: 80, variants: 12 });
/** The members that tell the items of an array apart. */
const TAGS = ['__typename', 'type', 'kind', 'event'];
const TYPE_NAMES = { o: 'object', a: 'array', s: 'string', i: 'integer', f: 'number', b: 'boolean', z: 'null' };
const TYPE_ORDER = ['o', 'a', 'i', 'f', 's', 'b', 'z'];

const DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}\.[A-Za-z]{2,}$/;
const URI = /^https?:\/\/\S+$/;
const MAP_KEY = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** An object with no prototype, for members named by data. */
const dict = () => Object.create(null);
/** obj[key] = value, as an own member even for __proto__. */
const setOwn = (obj, key, value) => Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
const own = (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined);

/** A node with nothing observed. */
export function newNode() {
  return { n: 0, t: {} };
}

const bump = (counts, key, by = 1) => {
  counts[key] = (counts[key] ?? 0) + by;
};

/** The format of a string, or null. */
function formatOf(text) {
  if (text.length > 64) return URI.test(text) && text.length <= 2048 ? 'uri' : null;
  if (DATE_TIME.test(text)) return 'date-time';
  if (DATE.test(text)) return 'date';
  if (UUID.test(text)) return 'uuid';
  if (EMAIL.test(text)) return 'email';
  if (URI.test(text)) return 'uri';
  return null;
}

/** Keep `value` (a string or number) among the node's examples and its few values, masked. */
function keepValue(node, value, name, parent) {
  const { value: shown, masked } = maskedValue(name, parent, value);
  const ex = (node.ex ??= []);
  let example = shown;
  if (typeof example === 'string' && example.length > LIMITS.exampleChars) example = `${example.slice(0, LIMITS.exampleChars - 1)}…`;
  if (ex.length < LIMITS.examples && !ex.includes(example)) ex.push(example);
  if (typeof value !== 'string') return;
  if (node.v === undefined) node.v = [];
  if (node.v === null || masked || value.length > LIMITS.valueChars || node.v.includes(value)) return;
  if (node.v.length >= LIMITS.values) node.v = null;
  else node.v.push(value);
}

/** Whether an object's members make it a map: keys that are values, or 20 or more of one type. */
function isMap(value, keys) {
  if (!keys.length) return false;
  if (keys.every((k) => MAP_KEY.test(k))) return true;
  if (keys.length < 20) return false;
  const kinds = new Set(keys.map((k) => typeOfValue(value[k])));
  return kinds.size === 1;
}

/** The type letter of a JSON value. */
function typeOfValue(value) {
  if (value === null) return 'z';
  if (Array.isArray(value)) return 'a';
  switch (typeof value) {
    case 'object':
      return 'o';
    case 'string':
      return 's';
    case 'boolean':
      return 'b';
    case 'number':
      return Number.isInteger(value) ? 'i' : 'f';
    default:
      return null;
  }
}

/** The tag of an array item: [key, value] for a member of TAGS with a short string, or null. */
function tagOf(value) {
  for (const key of TAGS) {
    const tag = own(value, key);
    if (typeof tag === 'string' && tag && tag.length <= LIMITS.valueChars && !maskedValue(key, '', tag).masked) return [key, tag];
  }
  return null;
}

/**
 * Observe `value`, parsed JSON, at `node`. `name` and `parent` are the key
 * it was under and the one above, for masking what is kept; `item` says it
 * is an item of an array, whose objects may be told apart by a tag.
 */
export function observe(node, value, name = '', parent = '', depth = 0, item = false) {
  const type = typeOfValue(value);
  if (!type) return node;
  node.n += 1;
  bump(node.t, type);
  if (type === 's') {
    const format = formatOf(value);
    if (format) bump((node.fm ??= {}), format);
    keepValue(node, value, name, parent);
  } else if (type === 'i' || type === 'f') {
    if (type === 'i' && !Number.isSafeInteger(value)) bump((node.fm ??= {}), 'int64');
    keepValue(node, value, name, parent);
  } else if (type === 'o' || type === 'a') {
    if (depth >= LIMITS.depth) {
      node.dx = true;
      return node;
    }
    if (type === 'a') {
      node.al = node.al ? [Math.min(node.al[0], value.length), Math.max(node.al[1], value.length)] : [value.length, value.length];
      const items = (node.i ??= newNode());
      const end = Math.min(value.length, LIMITS.items);
      for (let k = 0; k < end; k++) observe(items, value[k], name, parent, depth + 1, true);
    } else {
      const keys = Object.keys(value);
      if (isMap(value, keys)) {
        node.mc = (node.mc ?? 0) + 1;
        const values = (node.m ??= newNode());
        for (const key of keys.slice(0, LIMITS.items)) observe(values, value[key], name, parent, depth + 1);
        return node;
      }
      const tag = item ? tagOf(value) : null;
      let target = node;
      if (tag) {
        node.x ??= { key: tag[0], of: dict() };
        if (node.x.key === tag[0]) {
          if (!own(node.x.of, tag[1])) setOwn(node.x.of, tag[1], newNode());
          target = node.x.of[tag[1]];
          target.n += 1;
          bump(target.t, 'o');
        }
      }
      target.po = (target.po ?? 0) + 1;
      target.p ??= dict();
      for (const key of keys) {
        let child = own(target.p, key);
        if (!child) {
          if (Object.keys(target.p).length >= LIMITS.properties) {
            target.pm = true;
            continue;
          }
          child = setOwn(target.p, key, newNode())[key];
        }
        observe(child, value[key], key, name, depth + 1);
      }
    }
  }
  return node;
}

/** Observe a value sent as text, as a query or a form field is: typed by what it holds. */
export function observeText(node, text, name = '', parent = '') {
  const value = String(text);
  if (/^-?\d{1,15}$/.test(value)) return observe(node, Number(value), name, parent);
  if (/^-?\d{16,}$/.test(value)) {
    node.n += 1;
    bump(node.t, 's');
    bump((node.fm ??= {}), 'int64');
    keepValue(node, value, name, parent);
    return node;
  }
  if (/^-?\d+\.\d+$/.test(value) && value.length <= 20) return observe(node, Number(value), name, parent);
  if (value === 'true' || value === 'false') return observe(node, value === 'true', name, parent);
  return observe(node, value, name, parent);
}

/** Merge the maps of counts `a` and `b` into a new one. */
function mergeCounts(a, b) {
  if (!a && !b) return undefined;
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {})) out[k] = (out[k] ?? 0) + v;
  return out;
}

/** The members of `a` and `b`, merged into a new object with no prototype. */
function mergeDicts(a, b, merge) {
  const out = dict();
  for (const key of Object.keys(a ?? {})) setOwn(out, key, a[key]);
  for (const key of Object.keys(b ?? {})) setOwn(out, key, own(out, key) ? merge(out[key], b[key]) : b[key]);
  return out;
}

/** `a` and `b` merged into a new node: what observing both nodes' values gives. Neither is changed. */
export function mergeNodes(a, b) {
  if (!a?.n) return b ? structuredMerge(newNode(), b) : newNode();
  if (!b?.n) return structuredMerge(newNode(), a);
  return structuredMerge(structuredMerge(newNode(), a), b);
}

/** `b` merged into `out`, which is a node made here. */
function structuredMerge(out, b) {
  out.n += b.n;
  out.t = mergeCounts(out.t, b.t);
  if (b.fm) out.fm = mergeCounts(out.fm, b.fm);
  if (b.p) {
    const room = (p) => {
      const keys = Object.keys(p);
      if (keys.length <= LIMITS.properties) return p;
      const kept = dict();
      for (const key of keys.slice(0, LIMITS.properties)) setOwn(kept, key, p[key]);
      out.pm = true;
      return kept;
    };
    out.p = room(mergeDicts(out.p, b.p, mergeNodes));
    out.po = (out.po ?? 0) + (b.po ?? 0);
  }
  if (b.pm) out.pm = true;
  if (b.m) {
    out.m = mergeNodes(out.m, b.m);
    out.mc = (out.mc ?? 0) + (b.mc ?? 0);
  }
  if (b.x) {
    if (!out.x) out.x = { key: b.x.key, of: mergeDicts(null, b.x.of, mergeNodes) };
    else if (out.x.key === b.x.key) out.x = { key: out.x.key, of: mergeDicts(out.x.of, b.x.of, mergeNodes) };
  }
  if (b.i) out.i = mergeNodes(out.i, b.i);
  if (b.al) out.al = out.al ? [Math.min(out.al[0], b.al[0]), Math.max(out.al[1], b.al[1])] : [...b.al];
  if (b.v !== undefined) {
    if (out.v === undefined) out.v = b.v === null ? null : [...b.v];
    else if (out.v !== null) {
      if (b.v === null) out.v = null;
      else
        for (const value of b.v) {
          if (out.v.includes(value)) continue;
          if (out.v.length >= LIMITS.values) {
            out.v = null;
            break;
          }
          out.v.push(value);
        }
    }
  }
  if (b.ex) {
    out.ex ??= [];
    for (const example of b.ex) if (out.ex.length < LIMITS.examples && !out.ex.includes(example)) out.ex.push(example);
  }
  if (b.dx) out.dx = true;
  if (b.rep) out.rep = (out.rep ?? 0) + b.rep;
  return out;
}

/** Whether the node's strings are an enum: at least 10 values, fewer distinct than √n. */
function enumOf(node) {
  const strings = node.t.s ?? 0;
  if (!Array.isArray(node.v) || !node.v.length || strings < 10 || strings !== node.n - (node.t.z ?? 0)) return null;
  return node.v.length < Math.sqrt(strings) ? [...node.v].sort() : null;
}

/** The JSON types of a node, in a fixed order, a number covering integers. */
function typesOf(node) {
  const letters = TYPE_ORDER.filter((t) => node.t[t]);
  if (letters.includes('i') && letters.includes('f')) letters.splice(letters.indexOf('i'), 1);
  return letters;
}

/** The format all of a node's strings, or integers, share, or null. */
function sharedFormat(node) {
  for (const [format, count] of Object.entries(node.fm ?? {})) {
    if (format === 'int64' && count === (node.t.i ?? 0) + (node.t.s ?? 0) && count) return format;
    if (format !== 'int64' && count === node.t.s) return format;
  }
  return null;
}

/**
 * The node as a JSON Schema (2020-12, as OpenAPI 3.1 takes it): `type`, a
 * list for a union, `format`, `enum`, `properties` and `required` (present
 * in every object), `items`, `additionalProperties` for a map, `oneOf` with
 * a `discriminator` for tagged items. With `examples`, the masked examples.
 */
export function schemaOf(node, { examples = false } = {}) {
  if (!node?.n) return {};
  const letters = typesOf(node);
  const schema = {};
  const types = letters.map((t) => TYPE_NAMES[t]);
  if (types.length === 1) schema.type = types[0];
  else if (types.length) schema.type = types;
  const format = sharedFormat(node);
  if (format) schema.format = format;
  const values = enumOf(node);
  if (values) schema.enum = values;
  if (node.x) {
    const variants = Object.keys(node.x.of).sort();
    if (variants.length <= LIMITS.variants) {
      schema.oneOf = variants.map((value) => {
        const variant = schemaOf(node.x.of[value], { examples });
        variant.type = 'object';
        variant.properties ??= dict();
        setOwn(variant.properties, node.x.key, { const: value });
        variant.required = [...new Set([...(variant.required ?? []), node.x.key])].sort();
        return variant;
      });
      schema.discriminator = { propertyName: node.x.key };
    } else {
      let merged = newNode();
      for (const value of variants) merged = mergeNodes(merged, node.x.of[value]);
      Object.assign(schema, objectSchema(mergeNodes(merged, { n: 0, t: {}, p: node.p, po: node.po }), examples));
    }
  }
  if (node.p && !schema.oneOf) Object.assign(schema, objectSchema(node, examples));
  if (node.m && (node.mc ?? 0) >= (node.po ?? 0)) {
    delete schema.properties;
    delete schema.required;
    schema.additionalProperties = schemaOf(node.m, { examples });
  }
  if (node.i) schema.items = schemaOf(node.i, { examples });
  if (examples && node.ex?.length) schema.examples = [...node.ex];
  return schema;
}

function objectSchema(node, examples) {
  const out = {};
  const properties = dict();
  const keys = Object.keys(node.p ?? {}).sort();
  for (const key of keys) setOwn(properties, key, schemaOf(node.p[key], { examples }));
  out.properties = properties;
  const required = keys.filter((key) => node.p[key].n >= (node.po ?? 0));
  if (required.length) out.required = required;
  return out;
}

/** A member's name in a path: `.name`, or `["name"]` when it is not a plain word. */
const member = (key) => (/^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`);

/** What a line says of a node: its types, its format, how many values for an enum. */
function describe(node) {
  const words = [typesOf(node).map((t) => TYPE_NAMES[t]).join('|') || 'nothing'];
  const format = sharedFormat(node);
  if (format) words.push(format);
  const values = enumOf(node);
  if (values) words.push(values.length === 1 ? '(1 value)' : `(${values.length} values)`);
  return words.join(' ');
}

/**
 * The leaves of a node as lines, in a fixed order: `$.order.id integer
 * 13/13`, how many objects had it of those read, `(optional)` when not all;
 * an array as `$.lines[] array 0–6`, its items below it; a map's values as
 * `$.prices{}`; tagged items as `$.items[] (type=post)`; `(deeper not read)`
 * where the depth ran out.
 */
export function leafLines(node, path = '$') {
  const out = [];
  if (!node?.n) return out;
  walk(node, path, null, out);
  return out;
}

function walk(node, path, of, out) {
  const objectOnly = node.t.o === node.n && !node.dx;
  const presence = of === null ? '' : ` ${node.n}/${of}${node.n < of ? ' (optional)' : ''}`;
  if (node.al) out.push(`${path}[] array ${node.al[0] === node.al[1] ? node.al[0] : `${node.al[0]}–${node.al[1]}`}`);
  else if (!objectOnly || (!node.p && !node.m && !node.x)) {
    if (path !== '$' || !objectOnly) out.push(`${path} ${describe(node)}${presence}${node.dx ? ' (deeper not read)' : ''}`);
  }
  if (node.p) for (const key of Object.keys(node.p).sort()) walk(node.p[key], `${path}${member(key)}`, node.po ?? 0, out);
  if (node.m) {
    if (node.m.t.o === node.m.n && node.m.p) for (const key of Object.keys(node.m.p).sort()) walk(node.m.p[key], `${path}{}${member(key)}`, node.m.po ?? 0, out);
    else out.push(`${path}{} ${describe(node.m)} ${node.m.n}/${node.m.n}`);
  }
  if (node.x) {
    for (const value of Object.keys(node.x.of).sort()) {
      const variant = node.x.of[value];
      const tag = /^[\w.:-]+$/.test(value) ? value : JSON.stringify(value);
      for (const key of Object.keys(variant.p ?? {}).sort()) walk(variant.p[key], `${path} (${node.x.key}=${tag})${member(key)}`, variant.po ?? 0, out);
    }
  }
  if (node.i) {
    const items = node.i;
    if (items.t.o === items.n && (items.p || items.x || items.m) && !items.dx) walk(items, `${path}[]`, null, out);
    else if (items.n) out.push(`${path}[] ${describe(items)}${items.dx ? ' (deeper not read)' : ''}`);
  }
}

/** The member paths of a JSON object node, two levels down: what siblings' responses are compared by. */
export function keySet(node) {
  const keys = new Set();
  const add = (n, path, depth) => {
    if (!n?.p || depth > 2) return;
    for (const key of Object.keys(n.p)) {
      keys.add(`${path}${member(key)}`);
      add(n.p[key], `${path}${member(key)}`, depth + 1);
    }
  };
  add(node, '$', 1);
  return keys;
}

const XSSI = [")]}',", ")]}'", 'for(;;);', 'while(1);', 'while (1);', '{}&&'];
const JSONP = /^\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/;

/**
 * A body's JSON: { format, values }, format `json`, `jsonp` or `ndjson`, or
 * null for a body that is none. JSON is sniffed whatever the type says, an
 * XSSI prefix stripped and a JSONP call unwrapped; a body of NDJSON is read
 * a line at a time. A body over LIMITS.bodyChars is not parsed. A base64
 * body is decoded first.
 */
export function parseBody(text, mimeType = '', encoding = '') {
  if (typeof text !== 'string' || !text) return null;
  let body = text;
  if (encoding === 'base64') {
    if (text.length > (LIMITS.bodyChars * 4) / 3) return null;
    try {
      body = Buffer.from(text, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }
  if (body.length > LIMITS.bodyChars) return null;
  let start = 0;
  while (start < body.length && /\s/.test(body[start])) start += 1;
  for (const prefix of XSSI) {
    if (body.startsWith(prefix, start)) {
      start += prefix.length;
      break;
    }
  }
  const rest = start ? body.slice(start) : body;
  const type = String(mimeType).toLowerCase();
  const trimmed = rest.trimStart();
  if (/ndjson|jsonl|json-seq/.test(type)) return lines(rest);
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { format: 'json', values: [JSON.parse(rest)] };
    } catch {
      return trimmed.startsWith('{') && rest.includes('\n') ? lines(rest) : null;
    }
  }
  const call = JSONP.exec(rest);
  if (call) {
    const inner = rest.slice(call[0].length).replace(/\)\s*;?\s*$/, '');
    try {
      return { format: 'jsonp', values: [JSON.parse(inner)] };
    } catch {
      return null;
    }
  }
  return null;
}

/** NDJSON: each line that is not blank parsed, or null when one is not JSON. */
function lines(text) {
  const values = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      values.push(JSON.parse(line));
    } catch {
      return null;
    }
  }
  return values.length ? { format: 'ndjson', values } : null;
}
