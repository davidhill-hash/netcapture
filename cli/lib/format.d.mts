// Types of format.mjs, written by hand (see normalise.d.mts).

/** A byte count as the tables print it: 0, 512B, 3.4K, 12.0M, 1.2G. */
export declare const fmtBytes: (n: number | null | undefined) => string;

/** A count as the tables print it, with thousands separated: 7, 1,212. */
export declare const fmtCount: (n: number | null | undefined) => string;
