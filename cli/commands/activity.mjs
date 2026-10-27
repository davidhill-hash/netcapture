// The commands that read a capture's page activity: timeline, events, event,
// fields and outline. They need a server with the events feature, and say so
// on one without it.

import { policyLine } from '../../extension/policy.js';
import { fail, withProject } from '../lib/client.mjs';
// How a capture's page activity is printed.
import { eventLine, eventRef, filterRows, idsOf, listOf, quote } from '../lib/events.mjs';
// The map from the fields on screen to the fields of an API.
import { fieldJson, fieldLines, fieldMap, linksRecorded } from '../lib/fields.mjs';
// What the page showed, at a moment.
import { outlineLines, pickOutlines } from '../lib/outline.mjs';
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

/** The kinds of event only a capture that recorded page activity holds: the actions, navigations, tabs and marks. */
const ACTIVITY = new Set([...TRIGGERS, 'navigate', 'tab', 'mark']);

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

  const window = { from: from?.start ?? null, to: to?.end ?? null };
  let channels = null;
  if (frames) {
    // The channels whose entries run into the time asked for: their frames
    // are read from their entries, joined, or from the one entry a socket
    // is when it was recorded whole, as release 1.0 and other tools do.
    const runsInto = ({ request }, span) =>
      request.start === null || ((span.to === null || request.start < span.to) && (span.from === null || request.start + request.ms >= span.from));
    const all = channelsOf(read).filter((channel) => runsInto(channel, window));
    const joined = new Map();
    const fetched = new Set();
    // Every channel's entries through one pool, as many at once as the client reads.
    const readFrames = async (list) => {
      const todo = list.filter(({ request }) => !fetched.has(request.r));
      for (const { request } of todo) fetched.add(request.r);
      const entries = await client.entries(id, project, todo.flatMap(({ rows }) => rows));
      let at = 0;
      for (const { request, rows } of todo) {
        const own = entries.slice(at, (at += rows.length));
        const entry = own.some(isSegment) ? joinChannel(own) : own[0];
        if (entry) joined.set(request.r, entry);
      }
    };
    let wanted = all;
    if (limit > 0 && !grep) {
      // A page holds the frames of the channels that run into its time only:
      // it is chosen without frames first, around the frame --around names
      // by that frame's time.
      let plainRef = ref?.i === undefined ? (ref ? findRef(read, ref) : null) : null;
      if (ref?.i !== undefined) {
        const channel = all.find(({ request }) => request.rows.includes(ref.n));
        if (channel) await readFrames([channel]);
        const frame = findRef(withFrames(read, joined), ref);
        if (!frame) fail(`no ${aroundText} in ${id}`);
        // Without frames, no line is the frame's: the first at its time.
        plainRef = { kind: 'r', n: -1, t: frame.t };
      }
      const plain = selectLines(timelineLines(read, { requests, force: plainRef?.force ?? null, ...window }), { ...window, around: plainRef, limit });
      // A frame --around names begins its page, before the first line at its time.
      const span = ref?.i !== undefined && plain.span.from !== null ? { ...plain.span, from: Math.min(plain.span.from, plainRef.t) } : plain.span;
      wanted = all.filter((channel) => runsInto(channel, span));
    }
    await readFrames(wanted);
    read = withFrames(read, joined);
    channels = { channels: all.length, read: fetched.size };
  }

  const found = ref ? findRef(read, ref) : null;
  if (ref && !found) fail(`no ${aroundText} in ${id}`);
  const all = timelineLines(read, { requests, force: found?.force ?? null, ...window });
  const chosen = selectLines(all, { ...window, grep, around: found, limit });
  // Attribution says something only of a capture that recorded page
  // activity: by its policy, or, as on a server that keeps events but no
  // policy, by any event of the Actions stream in any tab (not a session, a
  // gap or a link, which a capture recorded Network only can hold too).
  const recorded = linksRecorded(index.capture) || (Array.isArray(events.events) && events.events.some((row) => ACTIVITY.has(row?.kind)));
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
    return console.log(JSON.stringify({ ...summary, frames: channels, policy: index.capture?.policy ?? null, lines: chosen.lines.map(lineJson) }, null, 2));
  }
  const qualifiers = [
    tab != null ? `tab ${tab}` : null,
    fromText != null ? `from ${fromText}` : null,
    toText != null ? `to ${toText}` : null,
    grep ? `matching ${quote(flag('grep'))}` : null,
    aroundText != null ? `around ${aroundText}` : null,
    requests !== 'api' ? `requests ${requests}` : null,
    !frames ? null : channels.read < channels.channels ? `frames of ${channels.read} of ${channels.channels} channels, those that run into these lines` : 'frames',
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

/**
 * What the page showed: an outline (docs/events.md#outline), the one named,
 * or the page at a moment (--at an event, a request or a time of day), by
 * default the last: the latest outline of its tab's top frame taken at or
 * before it, and with --frames all those of the frames inside it too. An
 * outline the same as an earlier one is printed as that one. Reads the
 * capture's event rows, and the outlines printed whole; for --at a request,
 * its index too.
 */
export async function outline({ client, flag }, id, ref) {
  if (!id) fail('outline takes the id of a capture');
  const format = formatOf(flag);
  const frames = choiceOf(flag, 'frames', ['top', 'all'], 'top or all') === 'all';
  const tab = flag('tab');
  if (tab != null && !/^\d+$/.test(tab)) fail('--tab takes a tab, as 3');
  const n = ref == null ? null : eventRef(ref);
  if (ref != null && n === null) fail('outline takes the outline to print, as e13');
  const atText = flag('at');
  if (atText != null && n !== null) fail('outline takes an outline or --at, not both');
  const at = atText == null ? null : /^\d{1,2}:\d{2}/.test(atText) ? { clock: atText } : parseRef(atText);
  if (atText != null && (!at || at.i !== undefined)) fail(`--at takes an event, a request or ${CLOCK_SAID}`);

  await client.requireEvents();
  const project = await client.projectOf(id);
  const rows = (await (await client.api(withProject(id, project, '&view=events'))).json()).events;
  const list = Array.isArray(rows) ? rows : [];
  const ids = idsOf(list);
  const byN = new Map(list.filter((row) => Number.isSafeInteger(row?.n)).map((row) => [row.n, row]));

  // The outline asked for, or the moment and tab the page is read at.
  let picked;
  if (n !== null) {
    const row = byN.get(n);
    if (!row) fail(`no e${n} in ${id}`);
    if (row.kind !== 'outline') fail(`e${n} is ${/^[a-z][a-z.-]{0,39}$/.test(String(row.kind)) ? `a ${row.kind} event` : 'not an outline'}; outlines are listed by events --kind outline`);
    // With --frames all, the frames inside the page as they were then.
    picked = { top: row, frames: frames && row.top === true ? pickOutlines(list, { at: row.t, tab: row.tab, frames: true }).frames : [] };
  } else {
    let moment = null;
    let inTab = tab;
    if (at?.kind === 'e') {
      const row = byN.get(at.n);
      if (!row) fail(`no ${atText} in ${id}`);
      moment = row.t;
      inTab ??= row.tab ?? null;
    } else if (at?.kind === 'r') {
      const index = await (await client.api(withProject(id, project, '&view=index'))).json();
      const row = (index.entries ?? []).find((entry) => entry?.n === at.n);
      if (!row) fail(`no ${atText} in ${id}`);
      moment = Date.parse(row.at);
      inTab ??= row.tab ?? null;
    } else if (at?.clock) {
      const span = spanOf(list, []);
      const read = parseClock(at.clock, span.first, span.last);
      if (!read) fail(`--at takes an event, a request or ${CLOCK_SAID}`);
      moment = read.end - 1;
    }
    picked = pickOutlines(list, { at: moment, tab: inTab, frames });
    if (!picked.top) {
      // None at all is not that the page showed nothing: they were not recorded.
      if (!list.some((row) => row?.kind === 'outline')) {
        const index = await (await client.api(withProject(id, project, '&view=index'))).json();
        fail(`outlines not recorded (policy: ${policyLine(index.capture)})`);
      }
      fail(`no outline of a top frame${inTab != null ? ` in tab ${inTab}` : ''}${atText != null ? ` at or before ${atText}` : ''} in ${id}`);
    }
  }

  /** An outline whole, and the one it is the same as, if it is: its n then, and that one whole. */
  const read = async (row) => {
    const event = (await (await client.api(withProject(id, project, `&view=event&n=${row.n}`))).json()).event;
    const same = typeof event?.detail?.same === 'string' ? (ids.get(event.detail.same) ?? null) : null;
    const shown = same !== null ? (await (await client.api(withProject(id, project, `&view=event&n=${same}`))).json()).event : event;
    const of = typeof row.of === 'string' ? (byN.get(ids.get(row.of)) ?? null) : null;
    return { row, event, same, shown, of };
  };
  const outlines = [];
  for (const row of [picked.top, ...picked.frames]) outlines.push(await read(row));
  if (format === 'json') {
    // Each as stored, and for one the same as another, with that one's detail and its n.
    const json = outlines.map(({ row, event, same, shown }) => ({ n: row.n, same, event: same === null ? event : { ...event, detail: shown.detail } }));
    return console.log(JSON.stringify({ capture: id, project, outlines: json }, null, 2));
  }
  outlines.forEach(({ row, same, shown, of }, i) => {
    if (i) console.log('');
    for (const line of outlineLines(row, { event: shown, same, ofRow: of, ids })) console.log(line);
  });
}
