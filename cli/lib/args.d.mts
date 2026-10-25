// Types of args.mjs, written by hand (see normalise.d.mts).

/** The value after `--<name>`, or `fallback` when there is no such flag. */
export type Flag = (name: string, fallback?: string | null) => string | null;

export interface Args {
  argv: readonly string[];
  command: string | undefined;
  positional: string[];
  flag: Flag;
}

export declare function parseArgs(argv: readonly string[]): Args;
