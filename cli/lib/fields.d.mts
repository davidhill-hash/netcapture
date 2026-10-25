// Types of fields.mjs, written by hand (see normalise.d.mts).

import type { EventRow } from './events.mjs';

/** An index row, as view=index gives it. */
export interface IndexRow {
  n?: number;
  method?: string;
  url?: string;
  req?: string;
  posted?: boolean;
  [member: string]: unknown;
}

/** A link event, and the event its value was entered in, or null. */
export interface Linked {
  link: EventRow & { e?: string; req?: string; at?: string; match?: string; masked?: string };
  entered: EventRow | null;
}

/** A request that carries values entered on the page: its index row, or null, its request id, and its links. */
export interface FieldRequest {
  row: IndexRow | null;
  req: string;
  links: Linked[];
}

export interface FieldMap {
  requests: FieldRequest[];
}

export declare function plain(value: unknown, max?: number): string;
export declare function hopOf(hops: readonly IndexRow[], at: string): IndexRow | null;
export declare function fieldMap(events: readonly unknown[] | null | undefined, entries: readonly unknown[] | null | undefined): FieldMap;
export declare function linksRecorded(capture: { policy?: unknown } | null | undefined): boolean;
export declare function enteredIn(row: EventRow | null | undefined): string;
export declare function linkNote(link: Linked['link'], entered: EventRow | null | undefined): string;
export declare function requestLine(request: FieldRequest): string;
export declare function fieldLines(map: FieldMap, options?: { grep?: string | null }): string[];
export declare function fieldJson(map: FieldMap): unknown[];
