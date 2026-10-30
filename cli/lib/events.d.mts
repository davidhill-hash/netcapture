// Types of events.mjs, written by hand (see normalise.d.mts).

/** An event row, as view=events gives it: the envelope, without the detail. */
export interface EventRow {
  n?: number;
  id?: string;
  kind?: string;
  t?: number;
  tab?: number | string;
  [member: string]: unknown;
}

/** Event numbers by event id: the first row of each id. */
export type EventIds = Map<string, number>;

export declare const NAME_CHARS: number;
export declare const TEXT_CHARS: number;
export declare function printable(value: unknown, max?: number): string;
export declare function quote(value: unknown, max?: number): string;
export declare function token(value: unknown, max?: number): string;
export declare function plain(value: unknown, max?: number): string;
export declare function ascii(value: unknown, max?: number, options?: { spaces?: boolean }): string;
export declare function idsOf(rows: readonly unknown[] | null | undefined): EventIds;
export declare function clock(t: unknown): string;
export declare function nearestTaken(rows: readonly EventRow[], kind: string, moment: number, tab?: number | string | null): EventRow | null;
export declare function describe(row: EventRow, ids?: EventIds | null): string;
export declare function eventLine(row: EventRow, ids?: EventIds | null): string;
export declare function listOf(text: string | null | undefined): string[] | null;
export declare function filterRows(
  rows: readonly EventRow[],
  options?: { kinds?: readonly string[] | null; tab?: string | number | null; grep?: string | null; limit?: number; ids?: EventIds | null },
): EventRow[];
export declare function eventRef(ref: unknown): number | null;
