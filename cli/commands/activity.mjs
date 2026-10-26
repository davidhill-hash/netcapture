// The commands that read a capture's page activity: timeline, events, event
// and fields. They need a server with the events feature, and say so on one
// without it.

import { policyLine } from '../../extension/policy.js';
import { fail, withProject } from '../lib/client.mjs';
// How a capture's page activity is printed.
import { eventLine, eventRef, filterRows, idsOf, listOf, quote } from '../lib/events.mjs';
// The map from the fields on screen to the fields of an API.
import { fieldJson, fieldLines, fieldMap, linksRecorded } from '../lib/fields.mjs';
// How a reader joins the entries of a live channel.
import { isSegment, joinChannel } from '../lib/normalise.mjs';
// The events and the requests in time, each request under the action it started after.
import {
  DEFAULT_LIMIT,
  TRIGGERS,
  buildTimeline,
  channelsOf,
  findRef,
  lineJson,
  parseClock,
  parseRef,
  selectLines,
  spanOf,
  summaryLines,
  timelineLines,
  withFrames,
} from '../timeline.mjs';

/** The --format a command was given: text, the default, or json. */
function formatOf(flag) {
  const format = flag('format', 'text');
  if (!['text', 'json'].includes(format)) fail('--format takes text or json');
  return format;
}

/** The value of `--<name>`, one of `values`, the first by default. */
function choiceOf(flag, name, values, said) {
  const value = flag(name, values[0]);
  if (!values.includes(value)) fail(`--${name} takes ${said}`);
  return value;
}

/** A regular expression as --grep takes it, case-insensitive; null without one. */
function grepOf(flag) {
  const grep = flag('grep');
  if (grep == null) return null;
  try {
    return new RegExp(grep, 'i');
  } catch (err) {
    return fail(`--grep takes a regular expression: ${err.message}`);
  }
}

const CLOCK_SAID = 'a time of day in UTC, as 10:15, 10:15:21 or 10:15:21.402';

/**
 * A capture's page activity and its requests in one list, in time: each
 * request under the last action, or page load, of its tab that it started
 * after, as cli/timeline.mjs reads them from the capture's events and its
 * index. With --frames on, the frames of its live channels, read from
 * their entries.
 */
export async function timeline({ client, flag }, id) {
  if (!id) fail('timeline takes the id of a capture');
  const format = formatOf(flag);
  const requests = choiceOf(flag, 'requests', ['api', 'all', 'none'], 'api, all or none');
  const frames = choiceOf(flag, 'frames', ['off', 'on'], 'on or off') === 'on';
  const limitText = flag('limit', String(DEFAULT_LIMIT));
  if (!/^\d+$/.test(limitText)) fail('--limit takes a number of lines, such as 50, or 0 for all of them');
  const limit = Number(limitText);
  const tab = flag('tab');
  if (tab != null && !/^\d+$/.test(tab)) fail('--tab takes a tab, as 3');
  const grep = grepOf(flag);
  const aroundText = flag('around');
  const ref = aroundText == null ? null : parseRef(aroundText);
  if (aroundText != null && !ref) fail('--around takes an event, a request or a frame, as e29, r618 or r402#17');
  const [fromText, toText] = [flag('from'), flag('to')];
  for (const [name, text] of [['from', fromText], ['to', toText]]) if (text != null && !parseClock(text, 0)) fail(`--${name} takes ${CLOCK_SAID}`);

  await client.requireEvents();
  const project = await client.projectOf(id);
  const [events, index] = await Promise.all([
    client.api(withProject(id, project, '&view=events')).then((res) => res.json()),
    client.api(withProject(id, project, '&view=index')).then((res) => res.json()),
  ]);
  let read = buildTimeline(events.events, index.entries, { tab });
  // Times of day are read on the day the capture began, every tab's, and on
  // the day after for one that ran past midnight; without a time in it, by
  // when it started and ended.
  const span = spanOf(events.events, index.entries);
  const first = span.first ?? Date.parse(index.capture?.startedAt ?? '');
  const last = span.last ?? Date.parse(index.capture?.endedAt ?? '');
  const from = fromText == null ? null : parseClock(fromText, first, last);
  let to = toText == null ? null : parseClock(toText, first, last);
  if (from && to && to.start < from.start) to = { start: to.start + 86_400_000, end: to.end + 86_400_000 };

  if (frames) {
    // The channels whose entries run into the time asked for: their frames
    // are read from their entries, joined, or from the one entry a socket
    // is when it was recorded whole, as release 1.0 and other tools do.
    const overlaps = ({ request }) =>
      request.start === null || ((to === null || request.start < to.end) && (from === null || request.start + request.ms >= from.start));
    const joined = new Map();
    for (const { request, rows } of channelsOf(read).filter(overlaps)) {
      const entries = await client.entries(id, project, rows);
      const entry = entries.some(isSegment) ? joinChannel(entries) : entries[0];
      if (entry) joined.set(request.r, entry);
    }
    read = withFrames(read, joined);
  }

  const found = ref ? findRef(read, ref) : null;
  if (ref && !found) fail(`no ${aroundText} in ${id}`);
  const all = timelineLines(read, { requests, force: found?.force ?? null, from: from?.start ?? null, to: to?.end ?? null });
  const chosen = selectLines(all, { from: from?.start ?? null, to: to?.end ?? null, grep, around: found, limit });
  // Attribution says something only of a capture that recorded actions.
  const recorded = linksRecorded(index.capture) || read.events.some((row) => TRIGGERS.includes(row.kind));
  const summary = {
    capture: id,
    project,
    events: events.count,
    requests: index.count,
    total: chosen.total,
    next: chosen.next,
    around: chosen.around,
    recorded,
  };
  if (format === 'json') {
    return console.log(JSON.stringify({ ...summary, policy: index.capture?.policy ?? null, lines: chosen.lines.map(lineJson) }, null, 2));
  }
  const qualifiers = [
    tab != null ? `tab ${tab}` : null,
    fromText != null ? `from ${fromText}` : null,
    toText != null ? `to ${toText}` : null,
    grep ? `matching ${quote(flag('grep'))}` : null,
    aroundText != null ? `around ${aroundText}` : null,
    requests !== 'api' ? `requests ${requests}` : null,
    frames ? 'frames' : null,
  ].filter(Boolean);
  for (const line of summaryLines({ ...summary, policy: policyLine(index.capture), shown: chosen.lines.length, qualifiers })) console.log(line);
  for (const line of chosen.lines) console.log(line.text);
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
