// Types of timeline.mjs, written by hand (see lib/normalise.d.mts): the web
// UI's Timeline tab is to import the module, so that it orders, nests and
// labels as `netcapture timeline` does.

import type { EventIds, EventRow } from './lib/events.mjs';
import type { IndexRow } from './lib/fields.mjs';

export declare const SKEW_MS: number;
export declare const WINDOW_MS: number;
export declare const QUICK_MS: number;
export declare const POLL_MS: number;
export declare const POLL_COUNT: number;
export declare const DEFAULT_LIMIT: number;
/** The kinds of event a request is listed under: the actions. */
export declare const TRIGGERS: readonly string[];
/** The kinds of event only a capture that recorded page activity holds: the actions, navigations, tabs and marks. */
export declare const ACTIVITY: readonly string[];
/** Whether a capture recorded page activity: by its policy, or by an event of ACTIVITY's kinds. */
export declare function activityRecorded(capture: { policy?: unknown } | null | undefined, events: readonly unknown[] | null | undefined): boolean;

/** exact: a navigation's document, or the request a browser's message is about; likely and nearby by score or carried values; background: folded whatever its score. */
export type Label = 'exact' | 'likely' | 'nearby' | 'background';

/** A value a request carries: the link event, and the n of the event the value was entered in. */
export interface Carried {
  link: EventRow & { e?: string; req?: string; at: string; match?: string; masked?: string };
  e: number | null;
}

/** A request: one index row, or a live channel's entries as one. */
export interface TimelineRequest {
  /** The n of its first index row. */
  r: number;
  /** The n of every index row it reads, a channel's segments included. */
  rows: number[];
  row: IndexRow;
  /** Its resource type in lower case, as it is compared: '' for none. */
  type: string;
  /** When it started, ms since the epoch, and for how long it ran. */
  start: number | null;
  ms: number;
  channel: boolean;
  links: Carried[];
  /** Why it is exact: a navigation's document request, or the request a `log` event names. */
  exact: 'navigation' | 'log' | null;
  anchor: TimelineEvent | null;
  /** Its start after its anchor's, in ms. */
  offset: number | null;
  score: number;
  /** How many like it began in its tab in the 30 s before. */
  polling: number;
  /** Null for a request listed under nothing that is not background. */
  label: Label | null;
  background: boolean;
  /** Whether --requests api shows it. */
  shown: boolean;
}

export interface TimelineEvent {
  type: 'event';
  t: number | null;
  /** When its window opens: 20 ms before an action, at a navigation's document. */
  from: number | null;
  e: number;
  row: EventRow;
  /** The requests listed under it, in time. */
  requests: TimelineRequest[];
}

export interface TimelineAlone {
  type: 'request';
  t: number | null;
  request: TimelineRequest;
}

export interface TimelineFrame {
  type: 'frame';
  t: number;
  request: TimelineRequest;
  /** Its place among the channel's frames. */
  i: number;
  channel: 'ws' | 'sse';
  frame: Record<string, unknown>;
}

/** The frames of a channel whose times are no time of day, as release 1.0.0 recorded them: how many, in the channel's place. */
export interface TimelineUntimed {
  type: 'untimed';
  t: number | null;
  request: TimelineRequest;
  count: number;
  channel: 'ws' | 'sse';
}

export type TimelineItem = TimelineEvent | TimelineAlone | TimelineFrame | TimelineUntimed;

export interface Timeline {
  items: TimelineItem[];
  requests: TimelineRequest[];
  byRow: Map<number, TimelineRequest>;
  ids: EventIds;
  events: EventRow[];
  first: number | null;
}

export interface TimelineLine {
  text: string;
  type: 'event' | 'request' | 'background' | 'frame' | 'untimed';
  depth: 0 | 1;
  block: number;
  /** The time of its block's first line. */
  bt: number | null;
  t: number | null;
  item: TimelineItem | null;
  request?: TimelineRequest;
  folded?: TimelineRequest[];
}

/** What a reference names: for a request, the request and the r to show though it folds; for a frame, its place too. */
export interface FoundRef {
  kind: 'e' | 'r';
  n: number;
  i?: number;
  t: number | null;
  request?: TimelineRequest;
  force?: Set<number>;
}

export declare function buildTimeline(events: readonly unknown[] | null | undefined, rows: readonly unknown[] | null | undefined, options?: { tab?: string | number | null }): Timeline;
export declare function channelsOf(timeline: Timeline): { request: TimelineRequest; rows: number[] }[];
export declare function withFrames(timeline: Timeline, joined: ReadonlyMap<number, unknown>): Timeline;
export declare function timelineLines(
  timeline: Timeline,
  options?: { requests?: 'api' | 'all' | 'none'; force?: ReadonlySet<number> | null; from?: number | null; to?: number | null },
): TimelineLine[];
export declare function selectLines(
  lines: readonly TimelineLine[],
  options?: { from?: number | null; to?: number | null; grep?: string | RegExp | null; around?: FoundRef | null; limit?: number },
): { lines: TimelineLine[]; total: number; next: number | null; around: string | null; span: { from: number | null; to: number | null } };
export declare function parseRef(text: unknown): { kind: 'e' | 'r'; n: number; i?: number } | null;
export declare function findRef(timeline: Timeline, ref: { kind: 'e' | 'r'; n: number; i?: number } | null): FoundRef | null;
export declare function spanOf(events: readonly unknown[] | null | undefined, rows: readonly unknown[] | null | undefined): { first: number | null; last: number | null };
export declare function parseClock(text: unknown, first: number | null, last?: number | null): { start: number; end: number } | null;
export declare function summaryLines(summary: {
  capture: string;
  project: string;
  policy: string;
  events: number;
  requests: number;
  shown: number;
  total: number;
  next?: number | null;
  around?: string | null;
  qualifiers?: readonly string[];
  recorded?: boolean;
}): string[];
export declare function lineJson(line: TimelineLine): Record<string, unknown>;
