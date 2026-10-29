// The project reports: endpoints, endpoint, channels, screens, screen,
// coverage, export --format openapi, and cache (export --format wacz is
// wacz.mjs's). Each reads every capture of a project (or those --capture
// names, or a local --file) through cli/inventory/reader.mjs and its cache,
// merges their digests (cli/inventory/merge.mjs, screens.mjs and
// coverage.mjs) and prints what docs/cli.md shows. Reports are computed
// here, in the CLI, from facts only: a server stores captures and runs no
// heuristic.

import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';

import { fail } from '../lib/client.mjs';
import { plain } from '../lib/events.mjs';
import { fmtBytes } from '../lib/format.mjs';
import { cacheRoot, openCache } from '../inventory/cache.mjs';
import { buildCoverage, buildResourceCoverage } from '../inventory/coverage.mjs';
import { FORMAT, buildInventory, canonicalJson, matchesOrigin, templateNotes } from '../inventory/merge.mjs';
import { openApiDocument } from '../inventory/openapi.mjs';
import { MAX_BODY, createReader, readHarFile } from '../inventory/reader.mjs';
import { parseRules } from '../inventory/rules.mjs';
import { buildScreens } from '../inventory/screens.mjs';
import { channelsLines, coverageLines, endpointLines, endpointsLines, resourcesLines, screenLines, screensLines } from '../inventory/text.mjs';
import { exportWacz } from './wacz.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

/** The --format a report was given: text, the default, or json. */
function formatOf(flag) {
  const format = flag('format', 'text');
  if (!['text', 'json'].includes(format)) fail('--format takes text or json');
  return format;
}

/** --max-body as bytes: 5000000, 500K or 5M. */
function maxBodyOf(flag) {
  const text = flag('max-body');
  if (text == null) return MAX_BODY;
  const m = /^(\d+)([KM]?)$/i.exec(text);
  if (!m) fail('--max-body takes a size in bytes, as 5000000, 500K or 5M');
  return Number(m[1]) * { '': 1, K: 1000, M: 1_000_000 }[m[2].toUpperCase()];
}

/** The rules of --rules, or none. */
export function rulesOf(flag) {
  const file = flag('rules');
  if (file == null) return parseRules('');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    fail(`--rules ${file}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
  }
  try {
    return parseRules(text);
  } catch (err) {
    return fail(`--rules ${file}: ${err.message}`);
  }
}

/** The cache of the configured server. */
export const cacheOf = (client) => openCache({ root: cacheRoot(), base: client.base });

/** A path under the home directory as ~/..., for printing. */
const tilde = (path) => (path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);

/**
 * The inventory a report reads: of --file, or of the project's captures on
 * the server, those --capture names or all of them. Resolves to {
 * inventory, templates, captures, rules, read, changed }, `captures` their
 * digests and `changed` the templates that changed since the last run of
 * the whole project. `origin` false reads every origin whatever --origin
 * says, as the screens do, which filter their own.
 */
async function inventoryOf({ client, flag }, { types = flag('types', 'api'), origin = flag('origin') } = {}) {
  if (!['api', 'all'].includes(types)) fail('--types takes api or all');
  const rules = rulesOf(flag);
  const file = flag('file');
  if (file != null) {
    const capture = await readHarFile(file, rules);
    const project = flag('project') ?? capture.project ?? capture.id;
    const { inventory, templates } = buildInventory({ project, captures: [capture], rules, types, origin: origin || null, version: VERSION });
    return { inventory, templates, captures: [capture], rules, read: { file }, changed: [] };
  }
  if (!client.secret) fail('NETCAPTURE_SECRET is not set; --file <path.har> reads a HAR without a server');
  const project = await projectOf(client, flag);
  const cache = cacheOf(client);
  const reader = createReader({ client, cache, rules, maxBody: maxBodyOf(flag) });
  const rows = await reader.listing(project);
  const asked = flag('capture');
  let chosen = rows;
  if (asked != null) {
    const ids = asked.split(',').filter(Boolean);
    const missing = ids.filter((id) => !rows.some((r) => r.id === id));
    if (missing.length) fail(`no capture called ${missing.join(', ')} in ${project}. \`netcapture list --project ${project}\` shows what there is.`);
    chosen = rows.filter((r) => ids.includes(r.id));
  }
  if (!chosen.length) fail(`${project} has no captures`);
  const refreshText = flag('refresh');
  const refresh = refreshText === 'all' ? 'all' : new Set(refreshText ? refreshText.split(',') : []);
  const captures = await reader.readCaptures(project, chosen, { refresh });
  const { inventory, templates } = buildInventory({ project, captures, rules, types, origin: origin || null, version: VERSION });
  let changed = [];
  // What changed since the last run is said of the whole project only.
  if (asked == null) {
    const before = await cache.readProject(project);
    changed = templateNotes(before?.templates, templates);
    await cache.writeProject(project, { templates });
    await cache.prune(project, new Set(rows.map((r) => r.id)));
  }
  return { inventory, templates, captures, rules, read: reader.read, changed };
}

/**
 * --project, or the server's one project: by view=projects when the server
 * lists it among its views, as the view is optional, else by the projects
 * its listing's rows name, newest first as the view orders them.
 */
async function projectOf(client, flag) {
  const named = flag('project');
  if (named) return named;
  const caps = await client.capabilities();
  let projects;
  if (Array.isArray(caps?.views) && caps.views.includes('projects')) {
    const listed = (await (await client.api('/api/captures?view=projects')).json()).projects;
    projects = (Array.isArray(listed) ? listed : []).map((p) => p?.project).filter((p) => typeof p === 'string');
  } else {
    const seen = new Set();
    for (let before = null; ; ) {
      const rows = await client.captures(null, { limit: 200, before });
      for (const row of rows ?? []) if (typeof row?.project === 'string') seen.add(row.project);
      if (!rows?.length || rows.length < 200) break;
      before = rows.at(-1).id;
    }
    projects = [...seen];
  }
  if (projects.length === 1) return projects[0];
  if (!projects.length) fail('nothing recorded yet');
  return fail(`pass --project <name>: the server has ${projects.length} projects (${projects.slice(0, 8).map((p) => plain(p, 80)).join(', ')}${projects.length > 8 ? ', ...' : ''})`);
}

/** `netcapture endpoints`: a project's endpoints, one line each under its origin. */
export async function endpoints(ctx) {
  const format = formatOf(ctx.flag);
  const { inventory, read, changed } = await inventoryOf(ctx);
  if (format === 'json') return console.log(canonicalJson(inventory));
  console.log(endpointsLines(inventory, { read, changed, types: ctx.flag('types', 'api') }).join('\n'));
}

/** The endpoints of `inventory` that `text` names: "GET /api/orders/{orderId}", a concrete path, a full URL, with or without an operation. */
export function findEndpoints(inventory, text) {
  const [method, target, ...rest] = String(text).trim().split(/\s+/);
  if (!method || !target) return [];
  const op = rest.join(' ') || null;
  let origin = null;
  let path = target;
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/]+)(\/.*)?$/i.exec(target);
  if (m) [origin, path] = [m[1], (m[2] ?? '/').split('?')[0]];
  else path = path.split('?')[0];
  const segs = path.split('/');
  const fits = (template) => {
    const want = template.split('/');
    return want.length === segs.length && want.every((s, i) => s === segs[i] || (/^\{[^}]+\}$/.test(s) && segs[i] !== ''));
  };
  const opName = (e) => [e.operation, e.operation?.replace(/^(?:graphql|jsonrpc):/, '')];
  const candidates = inventory.endpoints.filter((e) => e.method === method.toUpperCase() && (!origin || e.origin === origin) && (!op || opName(e).includes(op)));
  const exact = candidates.filter((e) => e.path === path);
  return exact.length ? exact : candidates.filter((e) => fits(e.path));
}

/** `netcapture endpoint "<METHOD> <path>"`: one endpoint, whole. */
export async function endpoint(ctx, ...words) {
  const text = words.filter(Boolean).join(' ');
  if (!text) fail('endpoint takes a method and a path, as "GET /api/orders/{orderId}"');
  const format = formatOf(ctx.flag);
  const { inventory } = await inventoryOf(ctx, { types: 'all' });
  const found = findEndpoints(inventory, text);
  const named = text.split(/\s+/).map((word) => plain(word, 120)).join(' ');
  if (!found.length) fail(`no endpoint ${named} in ${plain(inventory.project, 80)}. \`netcapture endpoints\` lists them.`);
  if (found.length > 1) {
    fail(`${named} is more than one endpoint; name it with its origin or operation:\n${found.map((e) => `  ${e.method} ${plain(`${e.origin}${e.path}`, 160)}${e.operation ? ` ${plain(e.operation, 60)}` : ''}`).join('\n')}`);
  }
  if (format === 'json') return console.log(canonicalJson({ format: FORMAT, project: inventory.project, endpoint: found[0] }));
  console.log(endpointLines(found[0]).join('\n'));
}

/** `netcapture channels`: a project's live channels. */
export async function channels(ctx) {
  const format = formatOf(ctx.flag);
  const { inventory } = await inventoryOf(ctx);
  if (format === 'json') return console.log(canonicalJson({ format: FORMAT, project: inventory.project, channels: inventory.channels }));
  if (!inventory.channels.length) return console.log(`${plain(inventory.project, 80)} · no live channels`);
  console.log(channelsLines(inventory).join('\n'));
}

/**
 * The screens a report reads, with their coverage: of every origin of the
 * project's captures, or of --origin's, every endpoint (types all) read
 * for what each screen calls and what its links and forms reached.
 */
async function screensOf(ctx) {
  const { inventory, templates, captures, rules, read } = await inventoryOf(ctx, { types: 'all', origin: false });
  const built = buildScreens({ captures, rules, inventory, templates });
  const origin = ctx.flag('origin');
  const screens = origin ? built.screens.filter((s) => matchesOrigin(s.origin, origin)) : built.screens;
  const coverage = buildCoverage({ screens, inventory, captures: built.captures });
  return { inventory, screens, coverage, captures, read };
}

/** `netcapture screens`: a project's screens, one line each under its origin. */
export async function screens(ctx) {
  const format = formatOf(ctx.flag);
  const { inventory, screens: list, coverage } = await screensOf(ctx);
  if (format === 'json') return console.log(canonicalJson({ format: FORMAT, project: inventory.project, captures: inventory.captures, screens: list }));
  if (!list.length) return console.log(`${plain(inventory.project, 80)} · no screens: no capture holds a top-level document or a navigation${ctx.flag('origin') ? ` on ${plain(ctx.flag('origin'), 120)}` : ''}`);
  console.log(screensLines(inventory.project, inventory.captures, list, coverage).join('\n'));
}

/**
 * The screens of `list` that `text` names: "GET /admin/posts", a path, a
 * concrete path, a URL, with or without the method, a hash route, and the
 * query that routes it (?page=edit), among others or alone. A query names
 * the screens whose routing it has, the one that routes by most of it
 * first; without one, every screen of the path is named.
 */
export function findScreens(list, text) {
  const words = String(text).trim().split(/\s+/);
  const method = words.length > 1 && /^[A-Za-z]+$/.test(words[0]) ? words.shift().toUpperCase() : null;
  const target = words.join(' ');
  if (!target) return [];
  let origin = null;
  let rest = target;
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/#?]+)(.*)$/i.exec(target);
  if (m) [origin, rest] = [m[1], m[2] || '/'];
  const hash = rest.indexOf('#');
  const beforeHash = hash === -1 ? rest : rest.slice(0, hash);
  // A fragment is part of a screen when it is a route (#/orders/42); an anchor in the page is not.
  const route = hash !== -1 && /^#!?\//.test(rest.slice(hash)) ? rest.slice(hash).split('?')[0] : '';
  const q = beforeHash.indexOf('?');
  const path = (q === -1 ? beforeHash : beforeHash.slice(0, q)) + route;
  const query = q === -1 ? null : new URLSearchParams(beforeHash.slice(q + 1));
  const routedBy = (s) => (s.routing ? [...new URLSearchParams(s.routing)] : []);
  const routes = (s) => query === null || routedBy(s).every(([name, value]) => query.getAll(name).includes(value));
  const fits = (template) => {
    const want = template.split('/');
    const have = path.split('/');
    return want.length === have.length && want.every((seg, i) => seg === have[i] || (/^\{[^}]+\}$/.test(seg) && have[i] !== ''));
  };
  const candidates = list.filter((s) => (!method || s.method === method) && (!origin || s.origin === origin) && routes(s));
  const exact = candidates.filter((s) => s.path === path);
  const found = exact.length ? exact : candidates.filter((s) => fits(s.path));
  if (query === null || !found.length) return found;
  const most = Math.max(...found.map((s) => routedBy(s).length));
  return found.filter((s) => routedBy(s).length === most);
}

/** `netcapture screen "<template>"`: one screen, whole. */
export async function screen(ctx, ...words) {
  const text = words.filter(Boolean).join(' ');
  if (!text) fail('screen takes a screen, as "GET /admin/posts/{postId}/edit" or a path');
  const format = formatOf(ctx.flag);
  const { inventory, screens: list } = await screensOf(ctx);
  const found = findScreens(list, text);
  const named = text.split(/\s+/).map((word) => plain(word, 120)).join(' ');
  if (!found.length) fail(`no screen ${named} in ${plain(inventory.project, 80)}. \`netcapture screens\` lists them.`);
  if (found.length > 1) fail(`${named} is more than one screen; name it with its origin or the query that routes it:\n${found.map((s) => `  ${s.method} ${plain(`${s.origin}${s.path}${s.routing ? `?${s.routing}` : ''}`, 160)}`).join('\n')}`);
  if (format === 'json') return console.log(canonicalJson({ format: FORMAT, project: inventory.project, screen: found[0] }));
  console.log(screenLines(found[0]).join('\n'));
}

/**
 * `netcapture coverage`: what the screens offered and the captures never
 * did; with `--resources`, what their snapshots named that no capture
 * stored, and the source maps never fetched.
 */
export async function coverage(ctx) {
  const format = formatOf(ctx.flag);
  const { inventory, screens: list, coverage: report, captures } = await screensOf(ctx);
  if (ctx.has?.('resources')) {
    const resources = buildResourceCoverage({ screens: list, captures, inventory });
    if (format === 'json') return console.log(canonicalJson({ format: FORMAT, project: inventory.project, resources }));
    return console.log(resourcesLines(inventory.project, resources).join('\n'));
  }
  if (format === 'json') return console.log(canonicalJson({ format: FORMAT, project: inventory.project, coverage: report }));
  console.log(coverageLines(inventory.project, report).join('\n'));
}

/** `netcapture export --format openapi`: one origin's API as an OpenAPI 3.1 document; `--format wacz` is one capture's WACZ (wacz.mjs). */
export async function exportReport(ctx, id) {
  const { flag } = ctx;
  const format = flag('format');
  if (format === 'wacz') return exportWacz(ctx, id);
  if (format === 'bundle') fail('export --format bundle is not in this version of netcapture; --format openapi and --format wacz are');
  if (format !== 'openapi') fail('export takes --format openapi or --format wacz');
  const examples = flag('examples', 'none');
  if (!['none', 'masked'].includes(examples)) fail('--examples takes none or masked');
  const scoped = id ? { ...ctx, flag: (name, fallback = null) => (name === 'capture' ? id : flag(name, fallback)) } : ctx;
  const { inventory } = await inventoryOf(scoped, { types: 'api' });
  const origins = [...new Set(inventory.endpoints.map((e) => e.origin))];
  if (!origins.length) fail(`${plain(inventory.project, 80)} has no API endpoints${flag('origin') ? ` on ${plain(flag('origin'), 120)}` : ''}`);
  if (origins.length > 1) fail(`an OpenAPI document describes one origin; pass --origin with one of: ${origins.map((o) => plain(o, 120)).join(', ')}`);
  const [origin] = origins;
  const document = openApiDocument(inventory, origin, { examples: examples === 'masked' });
  const text = `${JSON.stringify(document, null, 2)}\n`;
  // The default is a file of the directory the CLI runs in, whatever a HAR named its project.
  const fileName = (text) => String(text).replace(/[^A-Za-z0-9._-]/g, '_');
  const out = flag('out', `${fileName(inventory.project)}-${fileName(new URL(origin).host)}.openapi.json`);
  const paths = Object.keys(document.paths).length;
  const operations = Object.values(document.paths).reduce((n, item) => n + Object.keys(item).filter((k) => k !== 'parameters').length, 0);
  if (out === '-') return process.stdout.write(text);
  writeFileSync(out, text);
  console.log(`wrote ${plain(out, 1000)} (OpenAPI ${document.openapi} · ${paths} ${paths === 1 ? 'path' : 'paths'} · ${operations} ${operations === 1 ? 'operation' : 'operations'} · examples: ${examples})`);
}

/** `netcapture cache`: what the reports' cache holds for this server; `--clear <project>|all` removes it. */
export async function cache({ client, flag }) {
  const store = cacheOf(client);
  const clear = flag('clear');
  if (clear != null) {
    if (!clear) fail('--clear takes a project, or all');
    const removed = await store.clear(clear === 'all' ? null : clear);
    return console.log(`removed cached digests for ${clear === 'all' ? 'every project' : plain(clear, 80)} (${removed.captures} ${removed.captures === 1 ? 'capture' : 'captures'}, ${fmtBytes(removed.bytes)})`);
  }
  const stats = await store.stats();
  const total = stats.reduce((sum, s) => ({ captures: sum.captures + s.captures, bytes: sum.bytes + s.bytes }), { captures: 0, bytes: 0 });
  console.log(`cache     ${tilde(store.dir)} · ${total.captures} ${total.captures === 1 ? 'capture' : 'captures'} · ${fmtBytes(total.bytes)}`);
  for (const s of stats) console.log(`  ${plain(s.project, 80).padEnd(20)} ${String(s.captures).padStart(4)} ${s.captures === 1 ? 'capture ' : 'captures'}  ${fmtBytes(s.bytes).padStart(6)}`);
}

/** The line `status` prints of the cache. */
export async function cacheLine(client) {
  const store = cacheOf(client);
  const stats = await store.stats();
  const captures = stats.reduce((n, s) => n + s.captures, 0);
  const bytes = stats.reduce((n, s) => n + s.bytes, 0);
  return `cache     ${tilde(store.dir)} · ${captures} ${captures === 1 ? 'capture' : 'captures'} · ${fmtBytes(bytes)}`;
}
