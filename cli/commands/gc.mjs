// `netcapture gc`: the blobs a server keeps for a project, and the removal of
// those no capture refers to any more, on a server with the blobs feature
// (docs/protocol.md, view=blobs and the sweep).
//
//   netcapture gc --project <name> [--grace <time>] [--dry-run]
//   netcapture gc --list
//
// A sweep removes the project's blobs that none of its captures refers to
// and that were uploaded more than the grace ago, a day unless --grace says.
// It writes on the server; --dry-run asks what it would remove, and removes
// nothing. A server removes a bounded number of blobs a request and says
// when there are more, and gc asks again until there are none. A server
// that finds the project written while it sweeps, as one that is being
// recorded is, removes nothing: gc then says when to retry, and what the
// requests before removed, and exits 1, as for any sweep that did not
// happen.
//
// What a project holds comes in pages (view=blobs): its blobs and then the
// digests its captures refer to, each page a bounded amount of work for the
// server, whatever the project holds. gc joins them here: it is the client
// that holds a whole project's digests in memory, never a server. A page
// that fails stops gc, so that nothing is decided from a part of a project.

import { fail, fetchIdle, jsonOf, refused } from '../lib/client.mjs';
import { fmtBytes, fmtCount } from '../lib/format.mjs';

/** How long a blob is kept after its upload unless --grace says, in seconds. */
const DEFAULT_GRACE = 86_400;

/**
 * How long a sweep and a report wait for the application's route, in
 * milliseconds: longer than the 300 seconds it may run on Vercel
 * (maxDuration in app/api/captures/route.ts).
 */
export const REPORT_IDLE_MS = 330_000;

/** How many times a page the storage is too busy for is asked for, and the most gc waits between two, in seconds. */
const BUSY_TRIES = 4;
const BUSY_WAIT = 60;

/** A size in parentheses after a count, or nothing for none. */
const sized = (bytes) => (bytes ? ` (${fmtBytes(bytes)})` : '');
const plural = (n, one, many) => `${fmtCount(n)} ${n === 1 ? one : many}`;

const UNITS = { s: 1, m: 60, h: 3600, d: 86_400 };

/**
 * A --grace value, in seconds: a number of seconds, or a number with s, m, h
 * or d. Anything else stops the command before it asks the server anything.
 */
export function graceSeconds(text) {
  const match = /^(\d{1,9})([smhd]?)$/.exec(String(text ?? '').trim());
  if (!match) fail('--grace takes a time: seconds, or a number with s, m, h or d, such as 0, 3600, 90m or 7d');
  return Number(match[1]) * UNITS[match[2] || 's'];
}

/** A grace as gc prints it: 24h, 90m, 7d, 45s. */
export function graceText(seconds) {
  if (seconds % 86_400 === 0 && seconds >= 2 * 86_400) return `${seconds / 86_400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

/** How long to wait, as gc says it: 45 s, 10 min. */
const waitText = (seconds) => (seconds < 60 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`);

/** The seconds a refusal asks a client to wait, from its body or its Retry-After, or null. */
function retryAfter(res, body) {
  const value = Number.isSafeInteger(body?.retryAfter) ? body.retryAfter : Number(res.headers.get('retry-after'));
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * One page of view=blobs, by its query. A page the storage is too busy for
 * is asked for again after the wait the server asks for: on a store that
 * limits how fast it is read, a large project meets that limit as it is
 * walked. `busy` stops the command when it stays busy; any other refusal
 * stops it too.
 */
async function pageOf(client, query, busy) {
  const path = `/api/captures?${query}`;
  for (let tries = 1; ; tries++) {
    const res = await fetchIdle(`${client.base}${path}`, { headers: client.auth }, { what: path });
    if (res.status !== 503) {
      if (!res.ok) await refused(res);
      return jsonOf(res, path);
    }
    const body = await res.json().catch(() => null);
    const wait = retryAfter(res, body);
    if (tries === BUSY_TRIES) busy(wait);
    await new Promise((done) => setTimeout(done, Math.min(wait ?? 1, BUSY_WAIT) * 1000));
  }
}

/**
 * Every page of a walk of view=blobs, from `query`, one after the other.
 * Stops the command on an answer that is no such page, and on a cursor it
 * was given before, so that a server cannot keep it asking for ever.
 */
async function* pages(client, query, busy) {
  const seen = new Set();
  let cursor;
  do {
    const page = await pageOf(client, `${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, busy);
    yield page;
    cursor = page?.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || seen.has(cursor))) fail('the server gave a cursor that does not lead on');
    seen.add(cursor);
  } while (cursor !== undefined);
}

/**
 * What a project holds, from a whole walk: how many blobs and their stored
 * size, how many of them a capture refers to, and those none does, as
 * { digest, bytes, age }, age in seconds. The two lists are joined once both
 * are whole, so that a blob and a reference to it can come in any order.
 */
async function walkProject(client, project, busy) {
  const blobs = new Map();
  const referred = new Set();
  for await (const page of pages(client, `view=blobs&project=${encodeURIComponent(project)}`, busy)) {
    if (!Array.isArray(page?.blobs) || !Array.isArray(page?.refs)) fail("the server's answer to view=blobs is not a page of blobs");
    for (const blob of page.blobs) blobs.set(blob.digest, blob);
    for (const digest of page.refs) referred.add(digest);
  }
  const unreferenced = [...blobs.values()].filter((blob) => !referred.has(blob.digest));
  return {
    blobs: blobs.size,
    bytes: sum(blobs.values()),
    referenced: blobs.size - unreferenced.length,
    unreferenced,
  };
}

const sum = (blobs) => [...blobs].reduce((total, blob) => total + (Number(blob.bytes) || 0), 0);

/** What gc says when the server stays too busy to answer, and exits 1. */
const tooBusy = (not) => (wait) => fail(`${not}: the server is busy; retry ${wait ? `in ${waitText(wait)}` : 'later'}`);

export async function gc({ client, flag, has }) {
  const list = has('list');
  const project = flag('project');
  if (!list && !project) fail('gc needs --project <name>, or --list: it sweeps one project at a time');
  const grace = flag('grace') == null ? null : graceSeconds(flag('grace'));

  // A server without the feature would answer view=blobs with the listing,
  // and a sweep as a delete without an id.
  const caps = await client.capabilities();
  const listed = (key, name) => Array.isArray(caps?.[key]) && caps[key].includes(name);
  if (!listed('features', 'blobs') || !listed('views', 'blobs')) fail('this server does not keep blobs (no "blobs" feature)');

  if (list) return listProjects(client);

  const query = `view=blobs&project=${encodeURIComponent(project)}${grace === null ? '' : `&grace=${grace}`}`;
  if (has('dry-run')) {
    const keep = grace ?? DEFAULT_GRACE;
    const report = await walkProject(client, project, tooBusy('no report'));
    const removable = report.unreferenced.filter((blob) => blob.age >= keep);
    const within = report.unreferenced.length - removable.length;
    const after = keep ? ` and uploaded more than ${graceText(keep)} ago` : '';
    if (!report.blobs) return console.log(`blobs/${project}: no blobs`);
    console.log(
      `blobs/${project}: ${plural(report.blobs, 'blob', 'blobs')}${sized(report.bytes)} · ` +
        `${fmtCount(removable.length)} unreferenced${after}${sized(sum(removable))} would be removed` +
        (within > 0 ? `; ${fmtCount(within)} more, uploaded within ${graceText(keep)}, would be kept` : ''),
    );
    return;
  }

  // A server removes a bounded number of blobs a sweep, and says `more`
  // when it left some: gc sweeps again until it has none, or it removed
  // nothing, so that a server that says more and removes nothing cannot
  // keep it asking.
  const path = `/api/captures?${query}`;
  let removed = 0;
  let bytes = 0;
  for (;;) {
    const res = await fetchIdle(`${client.base}${path}`, { method: 'DELETE', headers: client.auth }, { what: path, idleMs: REPORT_IDLE_MS });
    if (res.status === 409 || res.status === 503) {
      const body = await res.json().catch(() => null);
      const wait = retryAfter(res, body);
      const when = wait ? `; retry in ${waitText(wait)}` : '; retry later';
      const so = removed ? `, after it removed ${fmtCount(removed)}${sized(bytes)}` : '';
      const not = removed ? 'not swept to the end' : 'not swept';
      if (res.status === 409) fail(`${not}: ${project} was written during the sweep (it may be recording)${so}${when}`);
      fail(`${not}: the server is busy${so}${when}`);
    }
    if (!res.ok) await refused(res);
    const swept = await jsonOf(res, path);
    removed += Number(swept.removed) || 0;
    bytes += Number(swept.bytes) || 0;
    if (swept.more === true && swept.removed > 0) continue;
    console.log(`swept blobs/${project}: removed ${fmtCount(removed)}${sized(bytes)} · kept ${fmtCount(swept.kept)}${sized(swept.keptBytes)}`);
    return;
  }
}

/** Every project that has blobs, and those of them that have no capture left, which view=projects does not list. */
async function listProjects(client) {
  const totals = new Map();
  for await (const page of pages(client, 'view=blobs', tooBusy('no list'))) {
    if (!Array.isArray(page?.projects)) fail("the server's answer to view=blobs is not a page of projects");
    for (const { project, blobs, bytes } of page.projects) {
      const row = totals.get(project) ?? { project, blobs: 0, bytes: 0 };
      totals.set(project, { project, blobs: row.blobs + blobs, bytes: row.bytes + bytes });
    }
  }
  const rows = [...totals.values()].sort((a, b) => (a.project < b.project ? -1 : a.project > b.project ? 1 : 0));
  if (!rows.length) return console.log('no project has blobs');
  const caps = await client.capabilities();
  let withCaptures = null;
  if (Array.isArray(caps?.views) && caps.views.includes('projects')) {
    const { projects: named } = await jsonOf(await client.api('/api/captures?view=projects'), '/api/captures?view=projects');
    withCaptures = new Set((named ?? []).map((p) => p.project));
  }
  for (const row of rows) {
    const orphan = withCaptures && !withCaptures.has(row.project) ? '  (no captures)' : '';
    console.log(`${row.project.padEnd(20)} ${fmtCount(row.blobs).padStart(6)} ${(row.blobs === 1 ? 'blob' : 'blobs').padEnd(5)} ${fmtBytes(row.bytes).padStart(7)}${orphan}`);
  }
}
