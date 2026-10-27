// Types of outline.mjs, written by hand (see normalise.d.mts).

import type { EventIds, EventRow } from './events.mjs';

/** A node of an outline (docs/events.md#outline), as its detail holds it. */
export interface OutlineNode {
  d: number;
  role?: string;
  name?: string;
  text?: string;
  value?: string | { masked: string };
  more?: number;
  ignored?: boolean;
  [member: string]: unknown;
}

/** The outlines that show the page at a moment: the top frame's, and with frames those of the frames inside it, in its document. */
export interface PickedOutlines {
  top: EventRow | null;
  frames: EventRow[];
}

export declare function pickOutlines(
  rows: readonly EventRow[] | null | undefined,
  options?: { at?: number | null; tab?: string | number | null; frames?: boolean },
): PickedOutlines;
export declare function nodeLines(node: OutlineNode | unknown): string[];
export declare function headLine(row: EventRow, options?: { event?: EventRow; same?: number | null; ofRow?: EventRow | null; ids?: EventIds | null }): string;
export declare function outlineLines(row: EventRow, options?: { event?: EventRow; same?: number | null; ofRow?: EventRow | null; ids?: EventIds | null }): string[];
