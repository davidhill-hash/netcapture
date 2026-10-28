// The command line of `netcapture`: the command, its positional arguments
// and its flags. Pure, with no I/O.
//
// Every flag takes a value, so neither a flag nor the word following it
// counts as a positional argument, except the few switches (SWITCHES),
// which are there or not. The command may therefore come before or after the
// flags: `--url … list` and `list --url …` are equivalent.

/** The flags that take no value: `gc --dry-run`, `gc --list`. */
export const SWITCHES = ['dry-run', 'list'];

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
  const takesValue = (arg) => arg?.startsWith('--') && !SWITCHES.includes(arg.slice(2));
  const [command, ...positional] = argv.filter((a, i) => !a.startsWith('--') && !takesValue(argv[i - 1]));
  return { argv, command, positional, flag, has };
}
