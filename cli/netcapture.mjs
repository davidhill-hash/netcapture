#!/usr/bin/env node
// netcapture command-line client. Lists, inspects, searches, downloads,
// imports and deletes captures on a netcapture server, and reads the page
// activity they recorded. No dependencies.
//
// This file reads the command line, checks that a server and a secret are
// configured, and runs the command. The commands are in cli/commands/, and
// what they share in cli/lib/: the command line (args.mjs), where the server
// and the secret come from (config.mjs), the server client (client.mjs) and
// the modules that print what a capture holds. Usage and configuration are
// in USAGE below and in docs/cli.md.

import { parseArgs } from './lib/args.mjs';
import { CliError, createClient } from './lib/client.mjs';
import { ROOT, secretFromEnvironment, serverFromEnvironment } from './lib/config.mjs';
import { event, events, fields, outline, timeline } from './commands/activity.mjs';
import { entry, get, index, list, projects, remove, search } from './commands/captures.mjs';
import { importFile } from './commands/import.mjs';
import { status, verify } from './commands/status.mjs';

const args = parseArgs(process.argv.slice(2));
const { command, positional, flag } = args;
const SECRET = secretFromEnvironment();
const BASE = serverFromEnvironment(flag);

const USAGE = `Usage: netcapture <command> [options]

Commands:
  projects                                  List projects
  list [--project <name>] [--limit <n>] [--before <id>]
                                            List captures, newest first
  index <id> [--grep <regex>] [--limit <n>] What was recorded, then one line per request
  entry <id> <n>                            One request, including bodies
  timeline <id> [--tab <n>] [--around <e#|r#>] [--from <hh:mm:ss>] [--to <hh:mm:ss>] [--grep <regex>]
           [--limit <n>] [--requests api|all|none] [--frames on|off] [--format text|json]
                                            Page activity and requests in time, each request
                                            under the action it started after
  events <id> [--kind <list>] [--tab <n>] [--grep <regex>] [--after <n>] [--limit <n>] [--format text|json]
                                            Page activity, one line per event
  event <id> <e#>                           One event, whole
  fields <id> [--grep <regex>] [--format text|json]
                                            The requests that carry values entered on the page, and where
  outline <id> [<e#>] [--at <e#|r#|hh:mm:ss>] [--tab <n>] [--frames top|all] [--format text|json]
                                            What the page showed: an outline, or the page at a moment
  search <id> <text> [--in url|body|all] [--limit <n>]
                                            Search URLs and bodies
  get <id> [--out <file>]                   Download the capture as a HAR file
  import <file.har> [--project <name>] [--label <text>]
                                            Upload an existing HAR file
  rm <id>                                   Delete a capture
  status                                    Show configuration, connectivity and what the server offers
  verify [<url>] [--assume <section>[,...]] Run the protocol conformance suite

Options:
  --url <address>      Server address (overrides NETCAPTURE_URL)
  --project <name>     Project, when an id exists in more than one

Environment:
  NETCAPTURE_URL       Server address
  NETCAPTURE_SECRET    Shared secret
  NETCAPTURE_PROJECT   Default project for import
`;

if (!command || !/^(list|projects|index|entry|timeline|events|event|fields|outline|search|get|import|rm|status|verify)$/.test(command)) {
  console.error(USAGE);
  process.exit(1);
}

// `verify <url>` names its own server; everything else needs one configured.
if (!BASE && !(command === 'verify' && positional[0])) {
  console.error(
    `No server configured.\n` +
      `  --url https://your-server       for this one command\n` +
      `  export NETCAPTURE_URL=…         or put NETCAPTURE_URL=… in ${ROOT}/.env.local`,
  );
  process.exit(1);
}

if (command !== 'status' && !SECRET) {
  console.error(
    `NETCAPTURE_SECRET is not set.\n` +
      `  export NETCAPTURE_SECRET=…    (or put it in ${ROOT}/.env.local)\n` +
      `It is the value of NETCAPTURE_SECRET on your netcapture server.`,
  );
  process.exit(1);
}

const ctx = { ...args, client: createClient({ base: BASE, secret: SECRET, flag }) };
const [a, b] = positional;
const run = {
  list: () => list(ctx),
  projects: () => projects(ctx),
  index: () => index(ctx, a),
  entry: () => entry(ctx, a, b),
  timeline: () => timeline(ctx, a),
  events: () => events(ctx, a),
  event: () => event(ctx, a, b),
  fields: () => fields(ctx, a),
  outline: () => outline(ctx, a, b),
  search: () => search(ctx, a, b),
  get: () => get(ctx, a),
  import: () => importFile(ctx, a),
  rm: () => remove(ctx, a),
  status: () => status(ctx),
  verify: () => verify(ctx, a),
}[command];

try {
  await run();
} catch (err) {
  if (!(err instanceof CliError)) throw err;
  console.error(err.message);
  process.exit(1);
}
