#!/usr/bin/env node
// netcapture command-line client. Lists, inspects, searches, downloads,
// imports and deletes captures on a netcapture server, reads the page
// activity they recorded, reports a project's endpoints, live channels,
// screens and coverage across its captures, exports a capture as a WACZ
// file, and removes the blobs no capture refers to any more. No
// dependencies.
//
// This file reads the command line, checks that a server and a secret are
// configured, and runs the command. The commands are in cli/commands/, and
// what they share in cli/lib/: the command line (args.mjs), where the server
// and the secret come from (config.mjs), the server client (client.mjs) and
// the modules that print what a capture holds. The reports are computed by
// the modules of cli/inventory/. Usage and configuration are in USAGE below
// and in docs/cli.md.

import { misplacedSwitch, parseArgs } from './lib/args.mjs';
import { CliError, createClient } from './lib/client.mjs';
import { ROOT, secretFromEnvironment, serverFromEnvironment } from './lib/config.mjs';
import { event, events, fields, outline, timeline } from './commands/activity.mjs';
import { entry, get, index, list, projects, remove, search } from './commands/captures.mjs';
import { gc } from './commands/gc.mjs';
import { importFile } from './commands/import.mjs';
import { cache, channels, coverage, endpoint, endpoints, exportReport, screen, screens } from './commands/reports.mjs';
import { snapshot, screenshot } from './commands/snapshot.mjs';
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
  snapshot <id> <e#|r#> [--out <dir>] [--urls folder|original]
                                            A snapshot of the page, or the next one after an event or
                                            a request, as a folder to open, scripts removed
  screenshot <id> <e#|r#> [--out <file>]    A screenshot, or the next one after an event or a request,
                                            as its WebP file
  search <id> <text> [--in url|body|all] [--limit <n>] [--blobs on|off]
                                            Search URLs and bodies, and with --blobs on
                                            the text bodies a server keeps as blobs
  get <id> [--out <file>]                   Download the capture as a HAR file
  endpoints [--types api|all] [--format text|json] [report options]
                                            A project's endpoints, across its captures
  endpoint "<METHOD> <path>" [--format text|json] [report options]
                                            One endpoint: parameters, data flows, shapes, evidence
  channels [--format text|json] [report options]
                                            A project's WebSockets and event streams, by message
  screens [--format text|json] [report options]
                                            A project's screens: titles, visits, forms, links, buttons
  screen "<METHOD> <path>" [--format text|json] [report options]
                                            One screen: what it offered, calls and loads, evidence
  coverage [--resources] [--format text|json] [report options]
                                            What the screens offered that no capture did: links never
                                            followed, forms never sent, buttons never clicked; with
                                            --resources, what snapshots named that no capture stored
  export [<id>] --format openapi [--origin <host>] [--out <file>|-] [--examples none|masked] [report options]
                                            A project's API on one origin as an OpenAPI 3.1 document
  export <id> --format wacz [--out <file>|-] [--secrets strip|keep] [--events network|all]
                                            One capture as a WACZ file, to replay offline;
                                            --file <path.har> in place of <id> exports a local HAR
  export [<id>] --format bundle --out <dir> [--secrets strip|keep] [--examples none|masked] [report options]
                                            A project's rebuild bundle: a folder a screen with its
                                            snapshot, screenshot, outline and endpoints, OpenAPI,
                                            channels, coverage, scripts, styles and assets
  cache [--clear <project>|all]             What the reports' cache holds, or remove it
  import <file.har> [--project <name>] [--label <text>]
                                            Upload an existing HAR file
  rm <id>                                   Delete a capture
  gc --project <name> [--grace <time>] [--dry-run]
                                            Remove the project's blobs no capture refers to,
                                            uploaded more than a day ago (--grace 0: any),
                                            or with --dry-run say what would be removed
  gc --list                                 Every project that has blobs, and their size
  status                                    Show configuration, connectivity and what the server offers
  verify [<url>] [--assume <section>[,...]] Run the protocol conformance suite

Options:
  --url <address>      Server address (overrides NETCAPTURE_URL)
  --project <name>     Project, when an id exists in more than one

Report options:
  --project <name>     The project, unless the server has only one
  --capture <id>[,...] Only these captures
  --file <path.har>    A local HAR file, with no server
  --origin <host>      Only this origin
  --rules <file>       Rules for templates, endpoints and screens (docs/export.md)
  --refresh <id>|all   Read these captures again, whatever the cache holds
  --max-body <size>    The largest body read from a blob (default 5M)

Environment:
  NETCAPTURE_URL       Server address
  NETCAPTURE_SECRET    Shared secret
  NETCAPTURE_PROJECT   Default project for import
`;

if (!command || !/^(list|projects|index|entry|timeline|events|event|fields|outline|snapshot|screenshot|search|get|import|rm|gc|status|verify|endpoints|endpoint|channels|screens|screen|coverage|export|cache)$/.test(command)) {
  console.error(USAGE);
  process.exit(1);
}

// A switch of another command, refused before anything is sent: `rm
// --dry-run <id>` and `import --dry-run <file>` would otherwise do what
// they do, with no dry run.
const misplaced = misplacedSwitch(args);
if (misplaced) {
  console.error(`${command} does not take --${misplaced}`);
  process.exit(1);
}

// `verify <url>` names its own server, and a report of a --file reads no
// server; everything else needs one configured.
const REPORTS = /^(endpoints|endpoint|channels|screens|screen|coverage|export)$/;
const offline = REPORTS.test(command) && flag('file') != null;
if (!BASE && !(command === 'verify' && positional[0]) && !offline) {
  console.error(
    `No server configured.\n` +
      `  --url https://your-server       for this one command\n` +
      `  export NETCAPTURE_URL=…         or put NETCAPTURE_URL=… in ${ROOT}/.env.local`,
  );
  process.exit(1);
}

if (command !== 'status' && command !== 'cache' && !offline && !SECRET) {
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
  snapshot: () => snapshot(ctx, a, b),
  screenshot: () => screenshot(ctx, a, b),
  outline: () => outline(ctx, a, b),
  search: () => search(ctx, a, b),
  get: () => get(ctx, a),
  endpoints: () => endpoints(ctx),
  endpoint: () => endpoint(ctx, ...positional),
  channels: () => channels(ctx),
  screens: () => screens(ctx),
  screen: () => screen(ctx, ...positional),
  coverage: () => coverage(ctx),
  export: () => exportReport(ctx, a),
  cache: () => cache(ctx),
  import: () => importFile(ctx, a),
  rm: () => remove(ctx, a),
  gc: () => gc(ctx),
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
