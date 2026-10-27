#!/usr/bin/env node
// netcapture command-line client. Lists, inspects, searches, downloads,
// imports and deletes captures on a netcapture server. No dependencies.
//
// Usage and configuration are in USAGE below and in docs/cli.md.

import { gzipSync } from 'node:zlib';
import { createWriteStream, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

// What a capture's policy says, as one line: shared with the extension,
// which writes the policy.
import { policyLine, presetLabel } from '../extension/policy.js';
// How a capture's page activity is printed.
import { eventLine, eventRef, filterRows, idsOf, listOf } from './lib/events.mjs';
// The map from the fields on screen to the fields of an API.
import { fieldJson, fieldLines, fieldMap, linksRecorded } from './lib/fields.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROTOCOL_VERSION = 1;

function fromEnvFile(name) {
  for (const file of ['.env.local', '.env']) {
    try {
      const text = readFileSync(resolve(ROOT, file), 'utf8');
      const line = text.split('\n').find((l) => l.startsWith(`${name}=`));
      if (line) return line.slice(name.length + 1).trim().replace(/^["']|["']$/g, '');
    } catch {
      /* next file */
    }
  }
  return null;
}

const SECRET = process.env.NETCAPTURE_SECRET || fromEnvFile('NETCAPTURE_SECRET');
const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
// Every flag takes a value, so neither a flag nor the word following it counts
// as a positional argument. The command may therefore come before or after the
// flags: `--url … list` and `list --url …` are equivalent.
const [command, ...positional] = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));

// --url overrides the environment for a single run, so one shell can reach both
// a local reference server and a remote one.
//
// There is deliberately no default server: this tool sends a secret that grants
// access to every capture, so the destination is never assumed.
const BASE = (flag('url') || process.env.NETCAPTURE_URL || fromEnvFile('NETCAPTURE_URL') || '').replace(/\/+$/, '');

const USAGE = `Usage: netcapture <command> [options]

Commands:
  projects                                  List projects
  list [--project <name>] [--limit <n>] [--before <id>]
                                            List captures, newest first
  index <id> [--grep <regex>] [--limit <n>] What was recorded, then one line per request
  entry <id> <n>                            One request, including bodies
  events <id> [--kind <list>] [--tab <n>] [--grep <regex>] [--after <n>] [--limit <n>] [--format text|json]
                                            Page activity, one line per event
  event <id> <e#>                           One event, whole
  fields <id> [--grep <regex>] [--format text|json]
                                            The requests that carry values entered on the page, and where
  search <id> <text> [--in url|body|all] [--limit <n>]
                                            Search URLs and bodies
  get <id> [--out <file>]                   Download the capture as a HAR file
  import <file.har> [--project <name>] [--label <text>]
                                            Upload an existing HAR file
  rm <id>                                   Delete a capture
  status                                    Show configuration, connectivity and what the server offers
  verify [<url>] [--assume <section>[,...]] Run the protocol conformance suite

Options:
  --url <address>      Server address (overrides NETCAPTURE_URL)
  --project <name>     Project, when an id exists in more than one

Environment:
  NETCAPTURE_URL       Server address
  NETCAPTURE_SECRET    Shared secret
  NETCAPTURE_PROJECT   Default project for import
`;

if (!command || !/^(list|projects|index|entry|events|event|fields|search|get|import|rm|status|verify)$/.test(command)) {
  console.error(USAGE);
  process.exit(1);
}

// `verify <url>` names its own server; everything else needs one configured.
if (!BASE && !(command === 'verify' && positional[0])) {
  console.error(
    `No server configured.\n` +
      `  --url https://your-server       for this one command\n` +
      `  export NETCAPTURE_URL=…         or put NETCAPTURE_URL=… in ${ROOT}/.env.local`,
  );
  process.exit(1);
}

if (command !== 'status' && !SECRET) {
  console.error(
    `NETCAPTURE_SECRET is not set.\n` +
      `  export NETCAPTURE_SECRET=…    (or put it in ${ROOT}/.env.local)\n` +
      `It is the value of NETCAPTURE_SECRET on your netcapture server.`,
  );
  process.exit(1);
}

// The secret goes in a header, never in the URL. The protocol also accepts
// ?key= so a capture can be opened by hand, but URLs are written to access
// logs, and this secret grants access to every capture the server holds.
const AUTH = { 'x-netcapture-secret': SECRET ?? '' };

async function api(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: AUTH });
  if (!res.ok) {
    console.error(`${res.status} ${res.statusText}: ${(await res.text()).slice(0, 300)}`);
    process.exit(1);
  }
  return res;
}

const fmtBytes = (n) => {
  if (!n) return '0';
  const units = ['B', 'K', 'M', 'G'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)}${units[i]}`;
};

const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');

async function captures(project, { limit = null, before = null } = {}) {
  const query = new URLSearchParams();
  if (project) query.set('project', project);
  if (limit) query.set('limit', String(limit));
  if (before) query.set('before', before);
  const { captures: rows } = await (await api(`/api/captures${query.size ? `?${query}` : ''}`)).json();
  return rows;
}

/** The largest page a server returns from a listing. */
const PAGE = 200;

/**
 * Look for one id in one project, in a single request whatever the capture's
 * age.
 *
 * The cursor is placed just above the id and one row is requested: if the
 * project holds the id, it is the first row below the cursor. `-` is the lowest
 * character a name may contain, so nothing valid sorts between `id` and `id-`.
 */
async function findIn(project, id) {
  if (id.length < 120) {
    const [first] = await captures(project, { limit: 1, before: `${id}-` });
    return first?.id === id ? first : null;
  }
  // An id at the 120-character name limit has no room for the cursor suffix,
  // so page through the project instead.
  for (let before = null; ; ) {
    const rows = await captures(project, { limit: PAGE, before });
    const hit = rows.find((c) => c.id === id);
    if (hit || rows.length < PAGE || rows[rows.length - 1].id < id) return hit ?? null;
    before = rows[rows.length - 1].id;
  }
}

/**
 * Work out which project a capture id belongs to.
 *
 * Every read route needs the project, and the listing already records it, so it
 * is looked up rather than required on the command line. --project skips the
 * lookup, and settles the case of the same id in two projects.
 *
 * Listing the newest page answers almost every lookup in one request. For an
 * older id this goes project by project, paging backwards with ?before= until
 * it has passed where the id would sort. Ids lead with a timestamp, so that
 * point is known without reading to the end.
 */
async function projectOf(id) {
  const explicit = flag('project');
  if (explicit) return explicit;

  const recent = await captures(null, { limit: PAGE });
  let matches = recent.filter((c) => c.id === id);
  const beyondRecent = recent.length === PAGE && recent[recent.length - 1].id > id;

  if (!matches.length && beyondRecent) {
    const { projects: all } = await (await api('/api/captures?view=projects')).json();
    for (const { project } of all) {
      const hit = await findIn(project, id);
      if (hit) matches.push(hit);
    }
  }

  if (!matches.length) {
    console.error(
      `no capture called ${id}. \`netcapture list\` shows what there is; pass --project if you know it.`,
    );
    process.exit(1);
  }
  if (matches.length > 1) {
    console.error(
      `${id} exists in more than one project (${matches.map((m) => m.project).join(', ')}). Pass --project <name>.`,
    );
    process.exit(1);
  }
  return matches[0].project;
}

const withProject = (id, project, extra = '') =>
  `/api/captures/${encodeURIComponent(id)}?project=${encodeURIComponent(project)}${extra}`;

async function list() {
  const rows = await captures(flag('project') || null, { limit: flag('limit'), before: flag('before') });
  if (!rows.length) return console.log(flag('before') ? 'nothing older than that' : 'nothing recorded yet');
  for (const c of rows) {
    const when = c.startedAt ? c.startedAt.replace('T', ' ').slice(0, 16) : '';
    const live = c.status === 'recording' ? ' ● recording' : '';
    // The events its finish counted, on a server with the events feature;
    // `events` lists them.
    const events = Number.isSafeInteger(c.events) && c.events >= 0 ? `${String(c.events).padStart(5)} events  ` : '';
    // The preset it was recorded with, from the policy a server with the
    // policy feature keeps; `index` prints the whole policy.
    console.log(
      `${c.id}  [${c.project}]\n  ${when}  ${String(c.entries ?? '?').padStart(5)} requests  ${events}` +
        `${fmtBytes(c.bytes).padStart(6)}${live}  ${presetLabel(c)}${c.label ? `  ${c.label}` : ''}`,
    );
  }
}

/**
 * What the server answers at GET /api/ingest, unauthenticated: its
 * capabilities, or null when it does not say.
 */
async function capabilities() {
  try {
    const res = await fetch(`${BASE}/api/ingest`);
    const caps = res.ok ? await res.json() : null;
    return caps && typeof caps === 'object' && !Array.isArray(caps) ? caps : null;
  } catch {
    return null;
  }
}

/**
 * Exit unless the server stores page activity: it lists the events feature,
 * and the views that read it. A server that does not would answer those
 * views with the whole HAR (docs/protocol.md).
 */
async function requireEvents() {
  const caps = await capabilities();
  const listed = (key) => Array.isArray(caps?.[key]) && caps[key];
  if (listed('features') && caps.features.includes('events') && listed('views') && caps.views.includes('events') && caps.views.includes('event')) return;
  console.error('this server does not store page activity (no "events" feature)');
  process.exit(1);
}

/**
 * A capture's page activity, one line per event, as view=events gives its
 * rows: without their detail, which `event` prints.
 */
async function events(id) {
  await requireEvents();
  const project = await projectOf(id);
  const after = flag('after');
  if (after != null && !/^\d+$/.test(after)) {
    console.error('--after takes the number of an event, such as 12');
    process.exit(1);
  }
  const format = flag('format', 'text');
  if (!['text', 'json'].includes(format)) {
    console.error('--format takes text or json');
    process.exit(1);
  }
  const data = await (await api(withProject(id, project, `&view=events${after != null ? `&after=${after}` : ''}`))).json();
  const kinds = listOf(flag('kind'));
  // A link names the event it links by its id: printed as that event's e<n>.
  const ids = idsOf(data.events);
  const rows = filterRows(data.events, { kinds, tab: flag('tab'), grep: flag('grep'), limit: Number(flag('limit', '0')) || 0, ids });
  if (format === 'json') return console.log(JSON.stringify({ capture: data.capture, count: data.count, events: rows }, null, 2));
  console.log(`${rows.length} of ${data.count} events${kinds ? ` (${kinds.join(', ')})` : ''}`);
  for (const row of rows) console.log(eventLine(row, ids));
}

/**
 * The map from the fields on screen to the fields of an API: the requests
 * that carry a value entered on the page, from the capture's link events
 * and its index rows, which name the requests by `req`. No entry is fetched.
 */
async function fields(id) {
  await requireEvents();
  const project = await projectOf(id);
  const format = flag('format', 'text');
  if (!['text', 'json'].includes(format)) {
    console.error('--format takes text or json');
    process.exit(1);
  }
  const grep = flag('grep');
  const [events, index] = await Promise.all([
    api(withProject(id, project, '&view=events')).then((res) => res.json()),
    api(withProject(id, project, '&view=index')).then((res) => res.json()),
  ]);
  const map = fieldMap(events.events, index.entries);
  // A capture that recorded no page activity has no links: they were not
  // recorded, which is not that no value was sent.
  const recorded = linksRecorded(index.capture) || map.requests.length > 0;
  if (format === 'json') return console.log(JSON.stringify({ capture: events.capture, recorded, requests: fieldJson(map) }, null, 2));
  if (!recorded) return console.log(`value links not recorded (policy: ${policyLine(index.capture)})`);
  for (const line of fieldLines(map, { grep })) console.log(line);
}

/** One event, whole, as the server stores it: its detail included, references left as they are. */
async function event(id, ref) {
  const n = eventRef(ref);
  if (n === null) {
    console.error('event takes the event to print, as e12 or 12');
    process.exit(1);
  }
  await requireEvents();
  const project = await projectOf(id);
  const data = await (await api(withProject(id, project, `&view=event&n=${n}`))).json();
  console.log(JSON.stringify(data.event, null, 2));
}

async function runVerify(url) {
  const { assumeArg, conformanceLine, parseAssume, verify } = await import('./verify.mjs');
  const target = (url || BASE).replace(/\/+$/, '');
  let assume;
  try {
    // An optional section to run even though the server does not advertise
    // it, for a server whose feature is still being built. A flag without a
    // value is refused, as verify.mjs refuses it, rather than taken for none.
    assume = parseAssume(assumeArg(argv));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  console.log(`verifying ${target}`);
  const { checks, failures, exercised } = await verify({ base: target, secret: SECRET, assume });
  if (failures.length) {
    console.log(`\n${failures.length} of ${checks} checks failed:`);
    for (const name of failures) console.log(`  · ${name}`);
    console.log('\nSee docs/protocol.md for the requirement behind each check.');
    process.exit(1);
  }
  console.log(`\nAll ${checks} checks passed. ${conformanceLine(target, exercised)}.`);
}

async function projects() {
  const res = await api('/api/captures?view=projects');
  const { projects: rows } = await res.json();
  if (!rows.length) return console.log('nothing recorded yet');
  for (const p of rows) {
    const when = p.newest ? p.newest.slice(0, 13).replace('-', '-') : '';
    console.log(
      `${p.project.padEnd(20)} ${String(p.captures).padStart(4)} captures  ` +
        `${fmtBytes(p.bytes).padStart(6)}  newest ${when}`,
    );
  }
}

async function index(id) {
  const project = await projectOf(id);
  const grep = flag('grep');
  const limit = Number(flag('limit', '0')) || 0;
  const { capture, count, entries } = await (await api(withProject(id, project, '&view=index'))).json();
  // What the capture recorded, so that a request without a body, or one that
  // is not there, can be told from what was never recorded.
  console.log(`policy: ${policyLine(capture)}`);
  let rows = entries;
  if (grep) {
    const re = new RegExp(grep, 'i');
    rows = rows.filter((e) => re.test(e.url || ''));
  }
  if (limit) rows = rows.slice(0, limit);
  console.log(`${rows.length} of ${count} requests`);
  for (const e of rows) {
    console.log(
      `${String(e.n).padStart(5)}  ${String(e.status ?? '---').padEnd(3)} ${String(e.method).padEnd(6)}` +
        ` ${String(e.ms).padStart(6)}ms ${fmtBytes(e.size).padStart(6)}  ${clip(e.url, 110)}` +
        `${e.hasBody ? '' : '  (no body)'}${e.error ? `  ✗ ${e.error}` : ''}`,
    );
  }
}

async function entry(id, n) {
  const project = await projectOf(id);
  const data = await (await api(withProject(id, project, `&view=entry&n=${Number(n)}`))).json();
  console.log(JSON.stringify(data.entry, null, 2));
}

async function search(id, q) {
  const project = await projectOf(id);
  const where = flag('in', 'all');
  const limit = flag('limit', '50');
  const path = withProject(id, project, `&view=search&q=${encodeURIComponent(q)}&in=${where}&limit=${limit}`);
  const data = await (await api(path)).json();
  console.log(`${data.hits} hits in ${data.scanned} requests`);
  for (const e of data.entries) {
    console.log(`${String(e.n).padStart(5)}  ${String(e.status ?? '---')} ${e.method} ${clip(e.url, 120)}`);
  }
}

async function get(id) {
  const project = await projectOf(id);
  const out = flag('out', `${id}.har`);
  const res = await api(withProject(id, project));
  await pipeline(Readable.fromWeb(res.body), createWriteStream(out));
  console.log(`wrote ${out}`);
}

/**
 * Uploads a HAR file produced elsewhere (for example a DevTools export) so
 * that it can be read with the same commands as a recorded capture.
 */
async function importFile(file) {
  const har = JSON.parse(readFileSync(file, 'utf8'));
  const entries = har?.log?.entries;
  if (!Array.isArray(entries)) {
    console.error(`${file} does not look like a HAR (no log.entries)`);
    process.exit(1);
  }

  const project = flag('project') || process.env.NETCAPTURE_PROJECT || 'default';
  const label = flag('label', basename(file).replace(/\.har$/i, ''));
  const stamp = (entries[0]?.startedDateTime || new Date().toISOString())
    .replace(/[-:]/g, '')
    .replace(/\..+/, '')
    .replace('T', '-');
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const id = `${stamp}-imported-${slug || 'har'}`;

  // Handshake before sending anything, as the recorder does, to learn the
  // server's chunk limit and features. Best effort: a server that does not
  // answer keeps the conservative default below, and is sent no feature.
  let target = 1_500_000;
  let features = [];
  try {
    const caps = await (await fetch(`${BASE}/api/ingest`)).json();
    if (Number(caps.maxChunkBytes) > 0) target = Math.min(target, Number(caps.maxChunkBytes));
    if (Array.isArray(caps.features)) features = caps.features;
    if (Number(caps.protocol) && Number(caps.protocol) !== PROTOCOL_VERSION) {
      console.error(`warning: server protocol is ${caps.protocol}, this CLI implements ${PROTOCOL_VERSION}`);
    }
  } catch {
    /* not fatal: the POSTs below report what is wrong */
  }

  /**
   * Resolves to the server's reply, `{}` when it is not JSON, or to null on a
   * 413 so the caller can send less.
   */
  const post = async (payload) => {
    const res = await fetch(`${BASE}/api/ingest`, {
      method: 'POST',
      headers: {
        ...AUTH,
        'content-type': 'application/octet-stream',
        'x-netcapture-encoding': 'gzip',
        'x-netcapture-protocol': String(PROTOCOL_VERSION),
      },
      body: gzipSync(JSON.stringify(payload)),
    });
    // Any 413 counts, JSON body or not: a proxy in front of the server can
    // refuse a body itself and will not answer in the protocol's format.
    if (res.status === 413) return null;
    if (!res.ok) {
      console.error(`${res.status}: ${(await res.text()).slice(0, 300)}`);
      process.exit(1);
    }
    return res.json().catch(() => ({}));
  };

  // A HAR that a netcapture server wrote carries its capture's metadata, and
  // with it the policy it was recorded under, which the new capture keeps on
  // a server that lists the policy feature.
  const policy = har.log._capture?.policy;
  const keepPolicy = features.includes('policy') && policy !== null && typeof policy === 'object' && !Array.isArray(policy);

  await post({
    op: 'start',
    captureId: id,
    project,
    label,
    startedAt: entries[0]?.startedDateTime || new Date().toISOString(),
    userAgent: har.log.browser?.name
      ? `${har.log.browser.name} ${har.log.browser.version ?? ''}`
      : 'imported',
    scope: 'imported',
    bodies: 'as-recorded',
    ...(keepPolicy ? { policy } : {}),
  });

  // A HAR that a netcapture server wrote also carries the capture's page
  // activity, `log._events`, which goes to a server that lists the events
  // feature, on chunks of their own after the entries' chunks. A server
  // without the feature is sent none, and the file's events are not imported.
  const events = Array.isArray(har.log._events) ? har.log._events : [];
  const sendEvents = events.length > 0 && features.includes('events');
  if (events.length && !sendEvents) {
    console.error(
      `note: this server does not store page activity (no "events" feature), so the file's ${events.length} events are not imported`,
    );
  }

  // Same chunking rule as the extension: whole entries, about 1.5 MB of JSON at
  // a time or the smaller maxChunkBytes the server asked for, so no single
  // request approaches the body limit. Events are cut the same way.
  let seq = 0;
  let stored = 0;
  let eventsRefused = false;
  const pages = har.log.pages ?? [];
  const send = async (field, batch) => {
    if (!batch.length || eventsRefused) return;
    const reply = await post({
      op: 'chunk',
      captureId: id,
      project,
      seq: seq + 1,
      entries: field === 'entries' ? batch : [],
      pages: seq === 0 ? pages : [],
      ...(field === 'events' ? { events: batch } : {}),
    });
    if (!reply) {
      // Too large for this server: split the batch and retry. A batch of one
      // cannot be split further, so report it rather than loop.
      if (batch.length === 1) {
        const what = field === 'entries' ? `request ${batch[0]?.request?.url ?? '?'}` : `event ${batch[0]?.id ?? '?'}`;
        console.error(`\n${what} is larger than this server accepts in one chunk`);
        process.exit(1);
      }
      const half = Math.ceil(batch.length / 2);
      await send(field, batch.slice(0, half));
      await send(field, batch.slice(half));
      return;
    }
    seq += 1;
    process.stdout.write(`\r  ${seq} chunks uploaded   `);
    if (field !== 'events') return;
    // The reply counts the events stored. A reply without a count equal to
    // the number sent is from a server that did not keep them, as when its
    // operator turned the feature off after the handshake: it is sent no
    // more, as the extension does (docs/protocol.md, events).
    if (reply.events === batch.length) {
      stored += batch.length;
      return;
    }
    eventsRefused = true;
    const counted = typeof reply.events === 'number' ? `counted ${reply.events} of ${batch.length}` : 'had no events count';
    console.error(
      `\nwarning: the server did not store the events it was sent (its reply ${counted}), ` +
        `so ${events.length - stored} of the file's ${events.length} events are not imported`,
    );
  };
  const upload = async (field, items) => {
    let batch = [];
    let bytes = 0;
    for (const item of items) {
      batch.push(item);
      bytes += JSON.stringify(item ?? null).length;
      if (bytes >= target) {
        await send(field, batch);
        batch = [];
        bytes = 0;
      }
    }
    await send(field, batch);
  };
  await upload('entries', entries);
  if (sendEvents) await upload('events', events);
  // The finish gives the file's number of events even when some were not
  // stored, so that a reader comparing it with what is stored sees the gap.
  await post({
    op: 'finish',
    captureId: id,
    project,
    endedAt: new Date().toISOString(),
    entries: entries.length,
    chunks: seq,
    ...(sendEvents ? { events: events.length } : {}),
  });
  console.log(`\n${id}  [${project}]  ${entries.length} requests${sendEvents ? `  ${stored} events` : ''}`);
}

async function remove(id) {
  const project = await projectOf(id);
  const res = await api(`/api/captures?id=${encodeURIComponent(id)}&project=${encodeURIComponent(project)}`, {
    method: 'DELETE',
  });
  console.log(await res.text());
}

async function status() {
  console.log(`server    ${BASE}`);
  // What it offers, which decides what it keeps: page activity needs the
  // events feature.
  const caps = await capabilities();
  if (caps) {
    const about = [caps.server, Number(caps.protocol) ? `protocol ${caps.protocol}` : null, caps.storage].filter((v) => typeof v === 'string' && v);
    if (about.length) console.log(`about     ${about.join(' · ')}`);
    const features = Array.isArray(caps.features) ? caps.features.filter((f) => typeof f === 'string') : [];
    console.log(`features  ${features.length ? features.join(', ') : 'none'}${features.includes('events') ? '' : ' (page activity is not stored)'}`);
    if (Array.isArray(caps.views)) console.log(`views     ${caps.views.join(', ')}`);
    if (Number(caps.maxChunkBytes) > 0) console.log(`limits    request ${fmtBytes(Number(caps.maxChunkBytes))}`);
  } else {
    console.log('features  unknown (the server did not say what it offers)');
  }
  console.log(`secret    ${SECRET ? 'set' : 'MISSING'}`);
  if (!SECRET) return;
  const res = await fetch(`${BASE}/api/captures?limit=1`, { headers: AUTH });
  console.log(`reach     ${res.status} ${res.statusText}`);
}

const [a, b] = positional;
const run = {
  list: () => list(),
  projects: () => projects(),
  index: () => index(a),
  entry: () => entry(a, b),
  events: () => events(a),
  event: () => event(a, b),
  fields: () => fields(a),
  search: () => search(a, b),
  get: () => get(a),
  import: () => importFile(a),
  rm: () => remove(a),
  status: () => status(),
  verify: () => runVerify(a),
}[command];

await run();
