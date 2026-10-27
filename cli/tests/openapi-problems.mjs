// What OpenAPI 3.1 requires of the documents `export --format openapi`
// writes, checked by the reports' tests (reports-command.test.mjs,
// inventory/openapi.test.mjs) without a validator, which would be a
// dependency.

/**
 * What OpenAPI 3.1 requires of what export writes: a version, an info
 * with a title and version, paths that begin with /, every path parameter
 * declared, required, in each operation, unique operationIds, responses
 * with descriptions, parameters in a place OpenAPI has, JSON Schema types,
 * security that names a scheme the components define, and no two paths of
 * the same hierarchy with different parameter names (/reports/{date} and
 * /reports/{reportId}), which OpenAPI forbids as identical. Returns the
 * problems found.
 */
export function openApiProblems(doc) {
  const problems = [];
  const TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);
  if (doc.openapi !== '3.1.0') problems.push(`openapi ${doc.openapi}`);
  if (typeof doc.info?.title !== 'string' || typeof doc.info?.version !== 'string') problems.push('info');
  const ids = new Set();
  const walkSchema = (schema, at) => {
    if (!schema || typeof schema !== 'object') return problems.push(`${at}: not a schema`);
    for (const t of [schema.type].flat().filter((x) => x !== undefined)) if (!TYPES.has(t)) problems.push(`${at}: type ${t}`);
    for (const [k, v] of Object.entries(schema.properties ?? {})) walkSchema(v, `${at}.${k}`);
    if (schema.items) walkSchema(schema.items, `${at}[]`);
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') walkSchema(schema.additionalProperties, `${at}{}`);
    for (const v of schema.oneOf ?? []) walkSchema(v, `${at}|`);
  };
  const hierarchies = new Map();
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    if (!path.startsWith('/')) problems.push(`path ${path}`);
    const hierarchy = path.replace(/\{[^}]*\}/g, '{}');
    if (hierarchies.has(hierarchy)) problems.push(`${hierarchies.get(hierarchy)} and ${path} are the same path`);
    hierarchies.set(hierarchy, path);
    const names = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    for (const [method, op] of Object.entries(item)) {
      if (!['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'].includes(method)) problems.push(`${path}: method ${method}`);
      if (ids.has(op.operationId)) problems.push(`operationId ${op.operationId} twice`);
      ids.add(op.operationId);
      const declared = (op.parameters ?? []).filter((p) => p.in === 'path');
      for (const name of names) if (!declared.some((p) => p.name === name && p.required === true)) problems.push(`${method} ${path}: {${name}} not declared`);
      for (const p of op.parameters ?? []) {
        if (!['path', 'query', 'header', 'cookie'].includes(p.in)) problems.push(`${method} ${path}: in ${p.in}`);
        walkSchema(p.schema, `${method} ${path} ${p.name}`);
      }
      if (!Object.keys(op.responses ?? {}).length) problems.push(`${method} ${path}: no responses`);
      for (const [status, r] of Object.entries(op.responses ?? {})) {
        if (typeof r.description !== 'string') problems.push(`${method} ${path} ${status}: no description`);
        if (!/^(?:[1-5]\d\d|default)$/.test(status)) problems.push(`${method} ${path}: status ${status}`);
        for (const [mime, media] of Object.entries(r.content ?? {})) walkSchema(media.schema, `${method} ${path} ${status} ${mime}`);
      }
      for (const [mime, media] of Object.entries(op.requestBody?.content ?? {})) walkSchema(media.schema, `${method} ${path} body ${mime}`);
      for (const s of op.security ?? []) for (const name of Object.keys(s)) if (!doc.components?.securitySchemes?.[name]) problems.push(`${method} ${path}: security ${name}`);
    }
  }
  return problems;
}
