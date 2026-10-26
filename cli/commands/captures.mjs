// The commands that read and manage captures: projects, list, index, entry,
// search, get and rm. Each takes the command line and the server client
// (see cli/netcapture.mjs) and prints what docs/cli.md shows.

import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// What a capture's policy says, as one line: shared with the extension,
// which writes the policy.
import { policyLine, presetLabel } from '../../extension/policy.js';
import { withProject } from '../lib/client.mjs';
// How strings a page or another client wrote are printed: a URL, an error.
import { TEXT_CHARS, ascii, token } from '../lib/events.mjs';
import { fmtBytes } from '../lib/format.mjs';
// How a reader joins the entries of a live channel.
import { isSegment, joinChannel } from '../lib/normalise.mjs';

export async function projects({ client }) {
  const res = await client.api('/api/captures?view=projects');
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

export async function list({ client, flag }) {
  const rows = await client.captures(flag('project') || null, { limit: flag('limit'), before: flag('before') });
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

export async function index({ client, flag }, id) {
  const project = await client.projectOf(id);
  const grep = flag('grep');
  const limit = Number(flag('limit', '0')) || 0;
  const { capture, count, entries } = await (await client.api(withProject(id, project, '&view=index'))).json();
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
  // A row's URL, method, status and error come from the entry, which a page,
  // a server it talked to or an imported HAR wrote. Each is printed as it is
  // when it is text such as Chrome and the extension write, and quoted,
  // escaped and clipped otherwise, as docs/cli.md says.
  for (const e of rows) {
    console.log(
      `${String(e.n).padStart(5)}  ${token(e.status ?? '---', 16).padEnd(3)} ${token(e.method, 16).padEnd(6)}` +
        ` ${String(e.ms).padStart(6)}ms ${fmtBytes(e.size).padStart(6)}  ${ascii(e.url ?? '', 110)}` +
        `${e.hasBody ? '' : '  (no body)'}${e.error ? `  ✗ ${ascii(e.error, TEXT_CHARS, { spaces: true })}` : ''}`,
    );
  }
}

/** How many entries of a live channel `entry` fetches at once. */
const CHANNEL_READS = 6;

/** `fn` of each of `items`, at most `limit` at a time, in their order. */
async function eachLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * One entry, or for one of a live channel's the whole channel: a WebSocket
 * or an event stream is recorded as a handshake entry and segments of its
 * frames, which a reader joins (cli/lib/normalise.mjs), so that the frames
 * are counted across them, as value links count them. The channel's entries
 * are the index rows with its request id, tab and type, which a server
 * gives with the events feature; on one without it, the entry is printed as
 * stored.
 */
export async function entry({ client }, id, n) {
  const project = await client.projectOf(id);
  const read = async (at) => (await (await client.api(withProject(id, project, `&view=entry&n=${at}`))).json()).entry;
  const stored = await read(Number(n));
  if (!isSegment(stored)) return console.log(JSON.stringify(stored, null, 2));
  const { entries: rows } = await (await client.api(withProject(id, project, '&view=index'))).json();
  const same = (rows ?? []).filter(
    (row) => row.req === stored._requestId && (row.tab ?? null) === (stored._tabId ?? null) && (row.type ?? null) === (stored._resourceType ?? null),
  );
  if (!same.some((row) => row.n === Number(n))) return console.log(JSON.stringify(stored, null, 2));
  const pieces = await eachLimited(same, CHANNEL_READS, (row) => (row.n === Number(n) ? stored : read(row.n)));
  console.log(JSON.stringify(joinChannel(pieces) ?? stored, null, 2));
}

export async function search({ client, flag }, id, q) {
  const project = await client.projectOf(id);
  const where = flag('in', 'all');
  const limit = flag('limit', '50');
  const path = withProject(id, project, `&view=search&q=${encodeURIComponent(q)}&in=${where}&limit=${limit}`);
  const data = await (await client.api(path)).json();
  console.log(`${data.hits} hits in ${data.scanned} requests`);
  for (const e of data.entries) {
    console.log(`${String(e.n).padStart(5)}  ${token(e.status ?? '---', 16)} ${token(e.method, 16)} ${ascii(e.url ?? '', TEXT_CHARS)}`);
  }
}

export async function get({ client, flag }, id) {
  const project = await client.projectOf(id);
  const out = flag('out', `${id}.har`);
  const res = await client.api(withProject(id, project));
  await pipeline(Readable.fromWeb(res.body), createWriteStream(out));
  console.log(`wrote ${out}`);
}

export async function remove({ client }, id) {
  const project = await client.projectOf(id);
  const res = await client.api(`/api/captures?id=${encodeURIComponent(id)}&project=${encodeURIComponent(project)}`, {
    method: 'DELETE',
  });
  console.log(await res.text());
}
