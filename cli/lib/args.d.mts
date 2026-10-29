// Types of args.mjs, written by hand (see normalise.d.mts).

/** The value after `--<name>`, or `fallback` when there is no such flag. */
export type Flag = (name: string, fallback?: string | null) => string | null;

/** The flags that take no value, by the command that has them. */
export declare const SWITCHES: Readonly<Record<string, readonly string[]>>;

export interface Args {
  argv: readonly string[];
  command: string | undefined;
  positional: string[];
  flag: Flag;
  /** Whether `--<name>` is on the command line, as a switch is asked. */
  has: (name: string) => boolean;
}

export declare function parseArgs(argv: readonly string[]): Args;

/** The first switch on the command line that its command does not have, or null. */
export declare function misplacedSwitch(args: Pick<Args, 'command' | 'has'>): string | null;
