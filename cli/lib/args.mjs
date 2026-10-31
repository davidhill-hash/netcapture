// The command line of `netcapture`: the command, its positional arguments
// and its flags. Pure, with no I/O.
//
// Every flag takes a value, so neither a flag nor the word following it
// counts as a positional argument, except a command's own switches
// (SWITCHES), which are there or not. The command may therefore come before
// or after the flags: `--url … list` and `list --url …` are equivalent.

/**
 * The flags that take no value, by the command that has them: `gc
 * --dry-run`, `gc --list`, `coverage --resources`. Given to any other command, a switch is a flag
 * like any other, which takes the word after it, so that `rm --dry-run <id>`
 * names no capture; the CLI refuses it before it sends anything (see
 * misplacedSwitch()).
 */
export const SWITCHES = { gc: ['dry-run', 'list'], coverage: ['resources'] };

/**
 * `argv` (process.argv without node and the script) as { argv, command,
 * positional, flag, has }: flag(name, fallback) gives the value after
 * `--<name>`, or `fallback` when there is no such flag; has(name) whether
 * `--<name>` is there, as a switch is asked.
 */
export function parseArgs(argv) {
  const flag = (name, fallback = null) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? fallback : argv[i + 1];
  };
  const has = (name) => argv.includes(`--${name}`);
  /** The indexes of the words that are neither a flag nor a flag's value, when `switches` take none. */
  const words = (switches) =>
    argv.flatMap((arg, i) => {
      const before = argv[i - 1];
      const value = before?.startsWith('--') && !switches.includes(before.slice(2));
      return arg.startsWith('--') || value ? [] : [i];
    });
  // The command is the first word whatever command a switch before it is
  // of; the other words are read by the command's own switches.
  const [at] = words(Object.values(SWITCHES).flat());
  const command = argv[at];
  const own = Object.hasOwn(SWITCHES, command ?? '') ? SWITCHES[command] : [];
  const positional = words(own)
    .filter((i) => i !== at)
    .map((i) => argv[i]);
  return { argv, command, positional, flag, has };
}

/**
 * The first switch on the command line that `command` does not have, such
 * as `--dry-run` given to rm or import, which would do what they do, or
 * null.
 */
export function misplacedSwitch({ command, has }) {
  const own = Object.hasOwn(SWITCHES, command ?? '') ? SWITCHES[command] : [];
  return [...new Set(Object.values(SWITCHES).flat())].find((name) => has(name) && !own.includes(name)) ?? null;
}
