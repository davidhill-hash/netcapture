// The rules file of the reports (`--rules <file>`): what a person knows of
// an API that its traffic does not show, one rule a line (docs/export.md,
// Rules). Pure: text in, rules out.
//
//   path /posts/{slug}                     these paths are one template, with these names
//   literal /posts/archive                 this path is never templated
//   split POST /rpc by body:$.method       one endpoint per value of this part of the request
//   route /index.php by query:page         the same, for a page that routes by a parameter
//   ignore origin metrics.example.com      leave this origin out
//   attr data-bs-target opens #id          an attribute the conventions table does not know
//
// A path may be preceded by a method and begin with an origin, as
// `path POST https://shop.example.com/carts/{token}/items`, to match those
// only. `#` begins a comment. `literal`, `split`, `route` and `attr` decide
// what a chunk's digest holds, so their text is part of the cache's key
// (digestKey); `path` and `ignore` apply when digests are merged, and change
// nothing that is cached. `literal` applies then too: no sibling or path
// rule makes its paths a template. `attr` adds an entry to the conventions
// table (conventions.json), before those it has, so that a rule of an
// attribute the table knows takes its place: `attr <attribute> link`,
// `click`, `method`, `remote`, `opens [#id]` or `request <METHOD>`.

import { createHash } from 'node:crypto';

import { CONVENTIONS } from './html.mjs';

const METHOD = /^[A-Z]+$/;
const ORIGIN = /^([a-z][a-z0-9+.-]*:\/\/[^/\s]+)(\/.*)?$/i;
const BY = /^(body|query|header):(.+)$/;
/** An attribute's name as a page writes one, @click and x-on:click included. */
const ATTRIBUTE = /^[a-z@:_][a-z0-9@:._-]{0,79}$/i;
const MEANS = ['link', 'click', 'method', 'remote', 'opens', 'request'];

/** `path`'s segments, after its leading slash. */
const segmentsOf = (path) => path.split('/').slice(1);
/** Whether a rule's segment is a parameter: `{name}`. */
const isParam = (segment) => /^\{[A-Za-z_][\w-]*\}$/.test(segment);

/** An origin as rules compare it: lower case, without a default port. */
function canonicalOrigin(text) {
  try {
    return new URL(text).origin;
  } catch {
    return null;
  }
}

/**
 * Whether `rule` ({ method, origin, path }) matches a request: its method,
 * when the rule names one; its origin, when it names one; and `path`, a raw
 * path or a skeleton, segment by segment, a rule's `{name}` matching any
 * one segment.
 */
export function ruleMatchesPath(rule, method, origin, path) {
  if (rule.method && rule.method !== method) return false;
  if (rule.origin && rule.origin !== origin) return false;
  const want = rule.segments;
  const have = segmentsOf(path);
  if (want.length !== have.length) return false;
  return want.every((segment, i) => isParam(segment) || segment === have[i]);
}

/**
 * The rules `text` holds: { path, literal, split, route, ignore, attr,
 * conventions, digestKey, ignores(origin) }, `conventions` the conventions
 * table with the `attr` rules before its own entries. Throws an Error
 * naming the line of a rule it cannot read.
 */
export function parseRules(text = '') {
  const rules = { path: [], literal: [], split: [], route: [], ignore: [], attr: [] };
  const digest = [];
  const lines = String(text).split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) return;
    const bad = (why) => {
      throw new Error(`rules, line ${i + 1}: ${why}`);
    };
    const words = line.split(/\s+/);
    const [kind] = words;
    if (kind === 'attr') {
      const [, attribute, means, ...rest] = words;
      const usage = '`attr <attribute> link|click|method|remote|opens [#id]|request <METHOD>`';
      if (!attribute || !means) bad(`attr takes ${usage}`);
      if (!ATTRIBUTE.test(attribute)) bad(`${JSON.stringify(attribute)} is not an attribute's name`);
      if (!MEANS.includes(means)) bad(`attr takes ${usage}, not ${JSON.stringify(means)}`);
      const entry = { name: attribute.toLowerCase(), means };
      if (means === 'request') {
        if (rest.length !== 1 || !METHOD.test(rest[0])) bad('attr ... request takes a method, as `attr data-post request POST`');
        entry.method = rest[0];
      } else if (!(rest.length === 0 || (means === 'opens' && rest.length === 1 && rest[0] === '#id'))) bad(`attr takes ${usage}`);
      rules.attr.push(entry);
      digest.push(['attr', entry.name, entry.means, entry.method ?? null]);
      return;
    }
    if (kind === 'ignore') {
      if (words.length !== 3 || words[1] !== 'origin') bad('ignore takes `ignore origin <host>` or `ignore origin <scheme>://<host>`');
      const target = words[2];
      const origin = /:\/\//.test(target) ? canonicalOrigin(target) : null;
      if (/:\/\//.test(target) && !origin) bad(`${JSON.stringify(target)} is not an origin`);
      rules.ignore.push(origin ? { origin } : { host: target.toLowerCase() });
      return;
    }
    if (!['path', 'literal', 'split', 'route'].includes(kind)) bad(`unknown rule ${JSON.stringify(kind)}`);
    let at = 1;
    const method = METHOD.test(words[at] ?? '') ? words[at++] : null;
    const target = words[at++];
    if (!target) bad(`${kind} takes a path`);
    const m = ORIGIN.exec(target);
    const origin = m ? canonicalOrigin(m[1]) : null;
    const path = m ? m[2] || '/' : target;
    if (m && !origin) bad(`${JSON.stringify(m[1])} is not an origin`);
    if (!path.startsWith('/')) bad(`the path of a rule must begin with /: ${JSON.stringify(target)}`);
    const rule = { method, origin, path, segments: segmentsOf(path) };
    if (kind === 'split' || kind === 'route') {
      if (words[at] !== 'by' || words.length !== at + 2) bad(`${kind} takes \`${kind} [METHOD] <path> by <body:$.path|query:name|header:name>\``);
      const by = BY.exec(words[at + 1]);
      if (!by) bad(`${kind} goes by body:, query: or header:, as body:$.method`);
      if (by[1] === 'body' && !/^\$(\.[^.[\]]+|\[\])*$/.test(by[2])) bad(`body: takes a JSON path, as $.method or $.params.op`);
      rule.by = { in: by[1], at: by[1] === 'header' ? by[2].toLowerCase() : by[2] };
    } else if (words.length !== at) {
      bad(`${kind} takes \`${kind} [METHOD] <path>\``);
    }
    if (kind === 'path' && !rule.segments.some(isParam)) bad('a path rule names at least one parameter, as {slug}');
    rules[kind].push(rule);
    if (kind !== 'path') digest.push([kind, method, origin, path, rule.by ?? null]);
  });
  return {
    ...rules,
    conventions: rules.attr.length ? [...rules.attr, ...CONVENTIONS] : CONVENTIONS,
    digestKey: createHash('sha256').update(JSON.stringify(digest)).digest('hex').slice(0, 16),
    /** Whether the origin of a request is one an ignore rule leaves out. */
    ignores(origin) {
      if (!rules.ignore.length) return false;
      let host = '';
      try {
        host = new URL(origin).hostname;
      } catch {
        /* no host */
      }
      return rules.ignore.some((rule) => (rule.origin ? rule.origin === origin : rule.host === host));
    },
  };
}
