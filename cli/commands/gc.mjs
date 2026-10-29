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
// A report or a sweep reads every refs file of the project before the
// server answers, and sends nothing until then: gc waits for one as long as
// the application may take to answer it (REPORT_IDLE_MS), not the minute it
// gives any other request.

import { fail, fetchIdle, jsonOf, refused } from '../lib/client.mjs';
import { fmtBytes, fmtCount } from '../lib/format.mjs';

/**
 * How long gc waits for the server to send something of a report, a sweep
 * or the listing of every project's blobs, in milliseconds: longer than the
 * 300 seconds the application's route may run on Vercel (maxDuration in
 * app/api/captures/route.ts), since it sends nothing until it is done.
 */
export const REPORT_IDLE_MS = 330_000;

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
    const path = `/api/captures?${query}`;
    const report = await jsonOf(await client.api(path, {}, { idleMs: REPORT_IDLE_MS }), path);
    const within = report.unreferenced - report.removable;
    const after = report.grace ? ` and uploaded more than ${graceText(report.grace)} ago` : '';
    if (!report.blobs) return console.log(`blobs/${project}: no blobs`);
    console.log(
      `blobs/${project}: ${plural(report.blobs, 'blob', 'blobs')}${sized(report.bytes)} · ` +
        `${fmtCount(report.removable)} unreferenced${after}${sized(report.removableBytes)} would be removed` +
        (within > 0 ? `; ${fmtCount(within)} more, uploaded within ${graceText(report.grace)}, would be kept` : ''),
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
  const path = '/api/captures?view=blobs';
  const { projects: rows } = await jsonOf(await client.api(path, {}, { idleMs: REPORT_IDLE_MS }), path);
  if (!rows?.length) return console.log('no project has blobs');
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
