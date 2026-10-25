// The commands that read a capture's page activity: events, event and
// fields. They need a server with the events feature, and say so on one
// without it.

import { policyLine } from '../../extension/policy.js';
import { fail, withProject } from '../lib/client.mjs';
// How a capture's page activity is printed.
import { eventLine, eventRef, filterRows, idsOf, listOf } from '../lib/events.mjs';
// The map from the fields on screen to the fields of an API.
import { fieldJson, fieldLines, fieldMap, linksRecorded } from '../lib/fields.mjs';

/** The --format a command was given: text, the default, or json. */
function formatOf(flag) {
  const format = flag('format', 'text');
  if (!['text', 'json'].includes(format)) fail('--format takes text or json');
  return format;
}

/**
 * A capture's page activity, one line per event, as view=events gives its
 * rows: without their detail, which `event` prints.
 */
export async function events({ client, flag }, id) {
  await client.requireEvents();
  const project = await client.projectOf(id);
  const after = flag('after');
  if (after != null && !/^\d+$/.test(after)) fail('--after takes the number of an event, such as 12');
  const format = formatOf(flag);
  const data = await (await client.api(withProject(id, project, `&view=events${after != null ? `&after=${after}` : ''}`))).json();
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
export async function fields({ client, flag }, id) {
  await client.requireEvents();
  const project = await client.projectOf(id);
  const format = formatOf(flag);
  const grep = flag('grep');
  const [events, index] = await Promise.all([
    client.api(withProject(id, project, '&view=events')).then((res) => res.json()),
    client.api(withProject(id, project, '&view=index')).then((res) => res.json()),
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
export async function event({ client }, id, ref) {
  const n = eventRef(ref);
  if (n === null) fail('event takes the event to print, as e12 or 12');
  await client.requireEvents();
  const project = await client.projectOf(id);
  const data = await (await client.api(withProject(id, project, `&view=event&n=${n}`))).json();
  console.log(JSON.stringify(data.event, null, 2));
}
