// Types of config.mjs, written by hand (see normalise.d.mts).

import type { Flag } from './args.mjs';

/** The root of the clone the CLI runs from. */
export declare const ROOT: string;
export declare function fromEnvFile(name: string): string | null;
export declare function secretFromEnvironment(): string | null;
export declare function serverFromEnvironment(flag: Flag): string;
