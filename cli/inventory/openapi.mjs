// One origin of an inventory (merge.mjs) as an OpenAPI 3.1.0 document
// (docs/export.md, OpenAPI). Pure.
//
// What it describes is what was recorded, not what the API allows: a
// schema says what every response seen had, `required` what every call
// sent or every body held, and an enum the few values seen. Each operation
// carries `x-netcapture`: how often it was called and in how many captures,
// the screens it was called from, its data flows, where an optional member
// was present, and evidence. A GraphQL or JSON-RPC endpoint is one
// operation, with each operation it was sent under in
// `x-netcapture-operations`, and its parameters, bodies and responses all
// of theirs, its schemas any of theirs (`anyOf`: two operations' bodies
// can have one shape, which `oneOf` rejects). Form bodies are application/x-www-form-urlencoded or
// multipart/form-data, a query name or a field a call sent more than once
// an array, a redirect's Location a header of its response, and security
// schemes are inferred from the names of headers and cookies, and an
// Authorization header's scheme, never their values. Examples and
// enums, which are recorded values, are left out unless asked for, and are
// then the masked examples the inventory holds and the enums read from
// what was not masked: one user's email, sent in every call, is an enum by
// quicktype's rule. A union's tags, which name its variants, are kept.

const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const MIMES = { json: 'application/json', form: 'application/x-www-form-urlencoded', multipart: 'multipart/form-data', xml: 'application/xml', text: 'text/plain', html: 'text/html', binary: 'application/octet-stream' };
const API_KEY_HEADER = /^(?:x-)?(?:api-?key|auth-?token|access-?token)$/i;
const SESSION_COOKIE = /sess|sid$|^sid|auth|token|jwt/i;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** An object with no prototype, for members named by data: properties, media types. */
const dict = () => Object.create(null);
/** obj[key] = value, as an own member even for __proto__. */
const setOwn = (obj, key, value) => Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
const own = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : undefined);

/**
 * A schema of the inventory (shapes.mjs schemaOf()) as the document holds
 * it: its nodes' `examples` and `enum` left out unless `examples`, and the
 * members it describes (`properties`) kept whatever they are called,
 * `examples`, `enum` and `__proto__` among them.
 */
function schemaFor(schema, examples) {
  if (!isObject(schema)) return schema;
  const out = {};
  for (const key of Object.keys(schema)) {
    if ((key === 'examples' || key === 'enum') && !examples) continue;
    const value = schema[key];
    let kept = value;
    if (key === 'properties' && isObject(value)) {
      kept = dict();
      for (const name of Object.keys(value)) setOwn(kept, name, schemaFor(value[name], examples));
    } else if ((key === 'items' || key === 'additionalProperties') && isObject(value)) kept = schemaFor(value, examples);
    else if (key === 'oneOf' && Array.isArray(value)) kept = value.map((v) => schemaFor(v, examples));
    setOwn(out, key, kept);
  }
  return out;
}

/**
 * A parameter's schema from its types and format, or a form field's. One
 * sent more than once in a call (`repeated`) is an array of such values,
 * which a query or a form serialises as the name repeated.
 */
function paramSchema(p, examples) {
  const types = p.types?.length ? p.types : ['string'];
  const schema = types.length === 1 ? { type: types[0] } : { type: types };
  if (p.format) schema.format = p.format;
  if (examples && p.enum) schema.enum = p.enum;
  if (examples && p.examples?.length) schema.examples = p.examples;
  return p.repeated ? { type: 'array', items: schema } : schema;
}

/** A file part's schema: a binary string, an array of them for a name sent with more than one file. */
function fileSchema(f) {
  const schema = { type: 'string', format: 'binary', ...(f.contentTypes?.length === 1 ? { contentMediaType: f.contentTypes[0] } : {}) };
  return f.repeated ? { type: 'array', items: schema } : schema;
}

/** The words of a path for an operationId: /shop/api/orders/{orderId} gives ShopApiOrdersByOrderId. */
function operationId(method, path, operation) {
  const words = path
    .split('/')
    .filter(Boolean)
    .map((s) => (/^\{.+\}$/.test(s) ? `By${s.slice(1, -1)}` : s))
    .map((s) => s.replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c ? c.toUpperCase() : '')))
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1));
  return `${method.toLowerCase()}${words.join('') || 'Root'}`;
}

/** The flows of an endpoint, as x-netcapture lists them: the parameter, its source, how often. */
function flowsOf(e) {
  const out = [];
  const add = (where, flows) => {
    for (const f of flows ?? []) {
      out.push({ parameter: where, from: `${f.from.method} ${f.from.origin}${f.from.path}${f.from.operation ? ` ${f.from.operation}` : ''}`, status: f.from.status, at: f.from.at, count: f.count, of: f.of });
    }
  };
  for (const p of e.parameters ?? []) add(`${p.in}:${p.name}`, p.flows);
  for (const f of e.requestBody?.fields ?? []) add(`${f.in}:${f.name}`, f.flows);
  for (const f of e.requestBody?.flows ?? []) out.push({ parameter: `body:${f.at}`, from: `${f.from.method} ${f.from.origin}${f.from.path}${f.from.operation ? ` ${f.from.operation}` : ''}`, status: f.from.status, at: f.from.at, count: f.count, of: f.of });
  return out;
}

/** Where each optional member of the bodies was present: { "200 $.order.coupon": "2/13" }. */
function presenceOf(e) {
  const out = {};
  for (const r of e.responses ?? []) for (const line of r.leaves) {
    const m = /^(\S+) .* (\d+)\/(\d+) \(optional\)$/.exec(line);
    if (m) out[`${r.status} ${m[1]}`] = `${m[2]}/${m[3]}`;
  }
  for (const line of e.requestBody?.leaves ?? []) {
    const m = /^(\S+) .* (\d+)\/(\d+) \(optional\)$/.exec(line);
    if (m) out[`request ${m[1]}`] = `${m[2]}/${m[3]}`;
  }
  return out;
}

/** An endpoint's request body, or null without one. */
function requestBodyOf(e, examples) {
  const kinds = Object.entries(e.requestBody?.kinds ?? {}).filter(([k]) => k !== 'none');
  if (!kinds.length) return null;
  const content = dict();
  for (const [kind] of kinds.sort((a, b) => b[1] - a[1])) {
    const mime = MIMES[kind] ?? 'application/octet-stream';
    if (kind === 'json' && e.requestBody.schema) setOwn(content, mime, { schema: schemaFor(e.requestBody.schema, examples) });
    else if (kind === 'form' || kind === 'multipart') {
      const properties = dict();
      const required = [];
      for (const f of e.requestBody.fields.filter((x) => (kind === 'form' ? x.in === 'form' : x.in === 'part'))) {
        setOwn(properties, f.name, f.file ? fileSchema(f) : paramSchema(f, examples));
        if (f.seen >= f.of) required.push(f.name);
      }
      setOwn(content, mime, { schema: { type: 'object', properties, ...(required.length ? { required: required.sort() } : {}) } });
    } else setOwn(content, mime, { schema: { type: 'string' } });
  }
  const withBody = kinds.reduce((n, [, c]) => n + c, 0);
  return { required: withBody >= e.calls, content };
}

/**
 * Schemas made one: the schema when they are all alike, else `anyOf`
 * them. Not `oneOf`, which accepts what exactly one of them does: the
 * operations of one URL describe what each was seen with, and a body of
 * one can be of another's shape too.
 */
function anyOf(schemas) {
  const distinct = [];
  for (const schema of schemas) if (!distinct.some((s) => JSON.stringify(s) === JSON.stringify(schema))) distinct.push(schema);
  return distinct.length === 1 ? distinct[0] : { anyOf: distinct };
}

/** Media types' schemas, several `{ [mime]: { schema } }` made one: each type's schemas as anyOf(). */
function mergedContent(contents) {
  const schemas = dict();
  for (const content of contents) {
    for (const mime of Object.keys(content)) {
      if (!own(schemas, mime)) setOwn(schemas, mime, []);
      schemas[mime].push(content[mime].schema);
    }
  }
  const out = dict();
  for (const mime of Object.keys(schemas)) setOwn(out, mime, { schema: anyOf(schemas[mime]) });
  return out;
}

/** The responses of the endpoints of one operation, by status: how often each was seen in all of them, and their bodies' schemas. */
function responsesOf(list, examples) {
  const statuses = new Map();
  for (const e of list) {
    for (const r of e.responses ?? []) {
      if (!r.status) continue;
      const item = statuses.get(r.status) ?? { count: 0, location: false, contents: [] };
      statuses.set(r.status, item);
      item.count += r.count;
      if (r.location) item.location = true;
      if (r.mime !== 'none') {
        const content = dict();
        setOwn(content, r.mime, { schema: r.schema ? schemaFor(r.schema, examples) : r.mime.includes('json') ? {} : { type: 'string' } });
        item.contents.push(content);
      }
    }
  }
  const out = {};
  for (const [status, item] of [...statuses].sort((a, b) => a[0] - b[0])) {
    const response = (out[String(status)] = { description: `Seen ${item.count} ${item.count === 1 ? 'time' : 'times'}` });
    if (item.location) response.headers = { Location: { description: 'Where the redirect went', schema: { type: 'string' } } };
    if (item.contents.length) response.content = mergedContent(item.contents);
  }
  if (!Object.keys(out).length) out.default = { description: 'No response was recorded' };
  return out;
}

/** The security schemes an endpoint's names suggest: { name: scheme }. */
function securityOf(e) {
  const schemes = {};
  for (const scheme of Object.keys(e.auth ?? {})) {
    const lower = scheme.toLowerCase();
    if (lower === 'other') continue;
    schemes[`${lower}Auth`] = { type: 'http', scheme: lower };
  }
  for (const p of e.parameters ?? []) {
    if (p.in === 'header' && API_KEY_HEADER.test(p.name)) schemes[`${p.name.replace(/[^A-Za-z0-9]+/g, '')}Header`] = { type: 'apiKey', in: 'header', name: p.name };
    if (p.in === 'cookie' && SESSION_COOKIE.test(p.name)) schemes[`${p.name.replace(/[^A-Za-z0-9]+/g, '')}Cookie`] = { type: 'apiKey', in: 'cookie', name: p.name };
  }
  return schemes;
}

/** One operation of an endpoint. */
function operationOf(e, examples) {
  const parameters = [];
  for (const p of e.parameters ?? []) {
    if (p.in === 'header' && /^(?:accept|content-type|authorization)$/i.test(p.name)) continue;
    const schema = p.in === 'cookie' ? { type: 'string' } : paramSchema(p, examples);
    parameters.push({ name: p.name, in: p.in, required: p.in === 'path' || p.seen >= p.of, schema });
  }
  const op = {
    operationId: operationId(e.method, e.path, null),
    summary: `${e.method} ${e.path}`,
    parameters,
    responses: responsesOf([e], examples),
    'x-netcapture': {
      calls: e.calls,
      captures: e.captures,
      screens: e.screens,
      flows: flowsOf(e),
      presence: presenceOf(e),
      evidence: e.evidence,
      ...(e.via ? { via: e.via } : {}),
    },
  };
  const body = requestBodyOf(e, examples);
  if (body) op.requestBody = body;
  if (!parameters.length) delete op.parameters;
  return op;
}

/**
 * Endpoints of one method and path merged into one operation, each in
 * x-netcapture-operations. Its parameters, body and responses are all of
 * theirs: what one operation sent and another did not is there, required
 * only when every operation required it, and a response is seen as often
 * as all of them saw it.
 */
function mergedOperation(list, examples) {
  if (list.length === 1 && !list[0].operation) return operationOf(list[0], examples);
  const ops = list.map((e) => ({ e, op: operationOf(e, examples) }));
  const [first] = ops;
  const merged = { ...first.op };
  merged.summary = `${first.e.method} ${first.e.path} (${list.map((e) => e.operation ?? 'none').join(', ')})`;
  merged['x-netcapture'] = { ...first.op['x-netcapture'], calls: list.reduce((n, e) => n + e.calls, 0), captures: Math.max(...list.map((e) => e.captures)) };
  merged['x-netcapture-operations'] = ops.map(({ e, op }) => ({ name: e.operation, calls: e.calls, ...(op.requestBody ? { requestBody: op.requestBody } : {}), responses: op.responses, 'x-netcapture': op['x-netcapture'] }));
  const parameters = new Map();
  for (const { op } of ops) {
    for (const p of op.parameters ?? []) {
      const key = `${p.in}\t${p.name}`;
      const have = parameters.get(key) ?? { ...p, of: 0, schemas: [] };
      parameters.set(key, have);
      have.of += 1;
      have.required &&= p.required;
      have.schemas.push(p.schema);
    }
  }
  delete merged.parameters;
  if (parameters.size) merged.parameters = [...parameters.values()].map(({ of, schemas, ...p }) => ({ ...p, required: p.in === 'path' || (p.required && of === ops.length), schema: anyOf(schemas) }));
  const bodies = ops.map(({ op }) => op.requestBody).filter(Boolean);
  delete merged.requestBody;
  if (bodies.length) merged.requestBody = { required: bodies.length === ops.length && bodies.every((b) => b.required), content: mergedContent(bodies.map((b) => b.content)) };
  merged.responses = responsesOf(list, examples);
  return merged;
}

/** One origin of `inventory` as an OpenAPI 3.1.0 document. With `examples`, the masked examples it holds. */
export function openApiDocument(inventory, origin, { examples = false } = {}) {
  const endpoints = inventory.endpoints.filter((e) => e.origin === origin && e.kind === 'api' && METHODS.has(e.method.toLowerCase()));
  const groups = new Map();
  for (const e of endpoints) {
    const key = `${e.path} ${e.method}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const paths = {};
  const ids = new Map();
  const schemes = {};
  for (const [, list] of [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    list.sort((a, b) => b.calls - a.calls || ((a.operation ?? '') < (b.operation ?? '') ? -1 : 1));
    const [first] = list;
    const op = mergedOperation(list, examples);
    // operationIds are unique within a document.
    const used = ids.get(op.operationId) ?? 0;
    ids.set(op.operationId, used + 1);
    if (used) op.operationId = `${op.operationId}${used + 1}`;
    const security = {};
    for (const e of list) Object.assign(security, securityOf(e));
    if (Object.keys(security).length) {
      Object.assign(schemes, security);
      op.security = Object.keys(security)
        .sort()
        .map((name) => ({ [name]: [] }));
    }
    (paths[first.path] ??= {})[first.method.toLowerCase()] = op;
  }
  // The day the newest capture began, of those whose start is a time.
  const starts = inventory.captures.map((c) => (typeof c.startedAt === 'string' ? Date.parse(c.startedAt) : NaN)).filter(Number.isFinite);
  const newest = starts.length ? new Date(Math.max(...starts)).toISOString() : null;
  const document = {
    openapi: '3.1.0',
    info: {
      title: `${inventory.project} · ${new URL(origin).host}`,
      version: newest ? newest.slice(0, 10) : '0',
      description: `What netcapture recorded of ${origin} in ${inventory.captures.length} ${inventory.captures.length === 1 ? 'capture' : 'captures'} of ${inventory.project}: schemas say what was seen, not what the API allows.`,
    },
    servers: [{ url: origin }],
    paths,
    'x-netcapture': { format: inventory.format, project: inventory.project, captures: inventory.captures.map((c) => c.id), generator: inventory.generator },
  };
  if (Object.keys(schemes).length) document.components = { securitySchemes: Object.fromEntries(Object.entries(schemes).sort((a, b) => (a[0] < b[0] ? -1 : 1))) };
  return document;
}
