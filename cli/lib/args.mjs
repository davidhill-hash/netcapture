// The command line of `netcapture`: the command, its positional arguments
// and its flags. Pure, with no I/O.
//
// Every flag takes a value, so neither a flag nor the word following it
// counts as a positional argument. The command may therefore come before or
// after the flags: `--url … list` and `list --url …` are equivalent.

/**
 * `argv` (process.argv without node and the script) as { argv, command,
 * positional, flag }, flag(name, fallback) giving the value after
 * `--<name>`, or `fallback` when there is no such flag.
 */
export function parseArgs(argv) {
  const flag = (name, fallback = null) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? fallback : argv[i + 1];
  };
  const [command, ...positional] = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
  return { argv, command, positional, flag };
}
