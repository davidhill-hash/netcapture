// Types of format.mjs, written by hand (see normalise.d.mts).

/** A byte count as the tables print it: 0, 512B, 3.4K, 12.0M, 1.2G. */
export declare const fmtBytes: (n: number | null | undefined) => string;
/** `s` cut to at most `n` characters, the last an ellipsis when it was cut. */
export declare const clip: (s: string | null | undefined, n: number) => string;
