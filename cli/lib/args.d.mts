// Types of args.mjs, written by hand (see normalise.d.mts).

/** The value after `--<name>`, or `fallback` when there is no such flag. */
export type Flag = (name: string, fallback?: string | null) => string | null;

/** The flags that take no value. */
export declare const SWITCHES: readonly string[];

export interface Args {
  argv: readonly string[];
  command: string | undefined;
  positional: string[];
  flag: Flag;
  /** Whether `--<name>` is on the command line, as a switch is asked. */
  has: (name: string) => boolean;
}

export declare function parseArgs(argv: readonly string[]): Args;
