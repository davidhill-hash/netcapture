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
import { clip, fmtBytes } from '../lib/format.mjs';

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
  for (const e of rows) {
    console.log(
      `${String(e.n).padStart(5)}  ${String(e.status ?? '---').padEnd(3)} ${String(e.method).padEnd(6)}` +
        ` ${String(e.ms).padStart(6)}ms ${fmtBytes(e.size).padStart(6)}  ${clip(e.url, 110)}` +
        `${e.hasBody ? '' : '  (no body)'}${e.error ? `  ✗ ${e.error}` : ''}`,
    );
  }
}

export async function entry({ client }, id, n) {
  const project = await client.projectOf(id);
  const data = await (await client.api(withProject(id, project, `&view=entry&n=${Number(n)}`))).json();
  console.log(JSON.stringify(data.entry, null, 2));
}

export async function search({ client, flag }, id, q) {
  const project = await client.projectOf(id);
  const where = flag('in', 'all');
  const limit = flag('limit', '50');
  const path = withProject(id, project, `&view=search&q=${encodeURIComponent(q)}&in=${where}&limit=${limit}`);
  const data = await (await client.api(path)).json();
  console.log(`${data.hits} hits in ${data.scanned} requests`);
  for (const e of data.entries) {
    console.log(`${String(e.n).padStart(5)}  ${String(e.status ?? '---')} ${e.method} ${clip(e.url, 120)}`);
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
