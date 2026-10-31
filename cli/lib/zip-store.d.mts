// Types of zip-store.mjs, written by hand (see normalise.d.mts).

/** The CRC-32 of `bytes`. */
export declare function crc32(bytes: Uint8Array): number;

/** A ZIP of `files`, each stored under its path. */
export declare function zipFiles(files: { path: string; bytes: Uint8Array }[]): Uint8Array;
