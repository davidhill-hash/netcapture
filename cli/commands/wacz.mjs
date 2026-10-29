// `netcapture export <id> --format wacz`: one capture as a WACZ file, which
// ReplayWeb.page opens offline (docs/export.md, WACZ). The capture is read
// through the server's chunk views when it offers them, else through its
// HAR download, a piece at a time, or from a local --file, and given to
// cli/wacz.mjs, which writes the file as it reads. What it prints is said
// to standard output, or to standard error when the WACZ goes to standard
// output (--out -).

import { createReadStream, readFileSync } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { CliError, fail } from '../lib/client.mjs';
import { plain, printable } from '../lib/events.mjs';
import { fmtBytes } from '../lib/format.mjs';
import { isName } from '../inventory/cache.mjs';
import { harItems } from '../inventory/har-split.mjs';
import { blobBodies, createReader } from '../inventory/reader.mjs';
import { parseRules } from '../inventory/rules.mjs';
import { SKIP_LABELS, createWaczWriter, fileSink, streamSink } from '../wacz.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

/** A count as the summary prints it: 4,212. */
const count = (n) => n.toLocaleString('en-US');
/** `n` and a noun, made plural when it is not 1. */
const counted = (n, one, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;
/** A name as a file of the directory the CLI runs in: what is not a letter, a digit, `.`, `_` or `-` written `_`. */
const fileName = (text) => String(text).replace(/[^A-Za-z0-9._-]/g, '_');

/** When the WACZ says it was made: SOURCE_DATE_EPOCH (seconds), for reproducible files, else now. */
function createdAt() {
  const epoch = process.env.SOURCE_DATE_EPOCH;
  if (epoch !== undefined && /^\d{1,12}$/.test(epoch)) return new Date(Number(epoch) * 1000);
  return new Date();
}

/** The listing row of capture `id` in `project`: the newest page just above it, as client.mjs looks one up, else page by page. */
async function rowOf(client, project, id) {
  if (id.length < 120) {
    const [first] = await client.captures(project, { limit: 1, before: `${id}-` });
    if (first?.id === id) return first;
  }
  for (let before = null; ; ) {
    const rows = await client.captures(project, { limit: 200, before });
    const hit = rows.find((c) => c.id === id);
    if (hit) return hit;
    if (rows.length < 200) return fail(`no capture called ${id} in ${plain(project, 80)}`);
    before = rows.at(-1).id;
  }
}

/**
 * The `_capture` of the HAR at `file`, wherever it is in `log`: a server's
 * download gives it before the entries, the extension's Save .har after
 * them, so the file is read through, its entries read past, until it is
 * found. A HAR is anyone's: its id and project are kept only when they are
 * names as the protocol allows them, else the id is the file's name.
 */
async function captureOfFile(file) {
  let found = null;
  let any = false;
  for await (const item of harItems(createReadStream(file), { items: false })) {
    any = true;
    if (item.kind === 'member' && item.name === '_capture') {
      found = item.value;
      break;
    }
  }
  // JSON that is an object, but with nothing in a `log`, is not a HAR either.
  if (!any) throw new Error('not a HAR: it has no log');
  const meta = found && typeof found === 'object' && !Array.isArray(found) ? found : {};
  return { ...meta, id: isName(meta.id) ? meta.id : basename(String(file)).replace(/\.har$/i, ''), project: isName(meta.project) ? meta.project : null };
}

/**
 * The lines the export prints once it has written `out`. `unread` says why
 * snapshots and screenshots, which are blobs, were not read, when some
 * were not: `file` for a local HAR, `server` for a server that serves no
 * blobs.
 */
export function summaryLines(summary, { out, secrets, events, unread = 'server' }) {
  const lines = [`wrote ${out === '-' ? 'the WACZ to standard output' : plain(out, 1000)} (${fmtBytes(summary.bytes)})`];
  lines.push(`  pages      ${counted(summary.pages, 'top-level document')} with a stored body`);
  const responses = [`${count(summary.responses)} with bodies${summary.revalidated ? ` (${counted(summary.revalidated, 'revalidated 304')} written as 200)` : ''}`];
  if (summary.ranges) responses.push(`${counted(summary.ranges, 'whole 206', 'whole 206s')} written as 200`);
  if (summary.redirects) responses.push(counted(summary.redirects, 'redirect'));
  const bodiless = summary.bodiless - summary.redirects;
  if (bodiless) responses.push(`${count(bodiless)} with no body by their status`);
  if (summary.websockets) responses.push(`${counted(summary.websockets, 'WebSocket channel')} (provisional records)`);
  lines.push(`  responses  ${responses.join(' · ')}`);
  if (summary.skipped) {
    const by = Object.entries(SKIP_LABELS)
      .filter(([reason]) => summary.skippedBy[reason])
      .map(([reason, label]) => `${label} ${count(summary.skippedBy[reason])}`);
    lines.push(`  skipped    ${count(summary.skipped)} (${by.join(' · ')}) → netcapture/skipped.jsonl`);
  } else {
    lines.push('  skipped    none');
  }
  // What the page showed, for a capture that recorded it.
  const extras = [];
  if (summary.snapshots) extras.push(`${counted(summary.snapshots, 'DOM snapshot')} (urn:netcapture:dom)${summary.texts ? `, the text of ${counted(summary.texts, 'page')}` : ''}`);
  if (summary.thumbnails) extras.push(counted(summary.thumbnails, 'thumbnail'));
  if (summary.snapshotsLeftOut) extras.push(`${counted(summary.snapshotsLeftOut, 'snapshot')} left out, recorded with Mask credentials off (--secrets keep includes them)`);
  const notRead = [summary.snapshotsUnread && counted(summary.snapshotsUnread, 'snapshot'), summary.thumbnailsUnread && counted(summary.thumbnailsUnread, 'thumbnail')].filter(Boolean);
  if (notRead.length) extras.push(`${notRead.join(' and ')} not written: ${unread === 'file' ? 'they are blobs of the server, which a HAR does not hold; export the capture by its id' : 'the server does not serve their blobs (view=blob)'}`);
  if (extras.length) lines.push(`  extras     ${extras.join(' · ')}`);
  const left = summary.eventsLeftOut ? `; ${counted(summary.eventsLeftOut, 'storage, log or other event')} left out` : '';
  lines.push(`  events     ${summary.events ? `${count(summary.events)} → netcapture/events.jsonl` : 'none written'}${left}`);
  const what = [
    secrets === 'strip' ? 'secret headers removed and requests masked again' : 'secret headers, requests and events kept as recorded (--secrets keep)',
    ...(summary.eventsMasked ? [`what was typed left out of ${counted(summary.eventsMasked, 'event')}, recorded with Mask credentials off`] : []),
    events === 'network' ? 'storage and log events left out (--events all to include)' : 'storage and log events included (--events all)',
  ].join('; ');
  const risk = secrets === 'strip' && events === 'network' ? 'tokens a server issued may still be in requests, responses and URLs' : 'this WACZ is a credential: keep it as you keep the capture';
  lines.push(`  secrets    ${what};`, `             ${risk}`);
  lines.push('replayable offline in ReplayWeb.page, with the bodies the capture kept (Full site keeps every body)');
  return lines;
}

/** `netcapture export <id> --format wacz`, or `--file <path.har>`. */
export async function exportWacz({ client, flag }, id) {
  const secrets = flag('secrets', 'strip');
  if (!['strip', 'keep'].includes(secrets)) fail('--secrets takes strip or keep');
  const events = flag('events', 'network');
  if (!['network', 'all'].includes(events)) fail('--events takes network or all');
  const file = flag('file');
  if (file != null && id) fail('export --format wacz takes a capture id or --file <path.har>, not both');
  if (file == null && !id) fail('export --format wacz takes the id of a capture, or --file <path.har>');
  const out = flag('out');
  if (out === '') fail('--out takes a file, or - for standard output');
  const toStdout = out === '-';
  // A ZIP's bytes on a terminal are noise at best, and escapes at worst.
  if (toStdout && process.stdout.isTTY) fail('--out - writes the WACZ to standard output, which is a terminal here: redirect it to a file or a pipe');
  const say = (line) => (toStdout ? process.stderr : process.stdout).write(`${line}\n`);
  // The default is a file of the directory the CLI runs in: a capture's id, or the HAR's name.
  const name = `${fileName(file != null ? basename(String(file)).replace(/\.har$/i, '') : id)}.wacz`;
  const path = toStdout ? null : out ?? name;
  // Refused before anything is read: the rename at the end would fail.
  if (out != null && !toStdout && (await stat(out).catch(() => null))?.isDirectory()) fail(`--out ${plain(out, 1000)}: a directory; give the file to write, such as ${plain(join(out, name), 1000)}`);

  /** A local HAR that cannot be read, as the CLI says so. */
  const unreadable = (err) => {
    if (err instanceof CliError) throw err;
    if (err.code === 'ENOENT') fail(`${plain(file, 1000)}: no such file`);
    fail(`${plain(file, 1000)}: ${printable(err.message, 300)}`);
  };
  /** A failure to write the WACZ, said as one of --out's, or of standard output's. */
  const unwritable = (err) => {
    if (err instanceof CliError) throw err;
    fail(`${path ? `--out ${plain(path, 1000)}` : 'standard output'}: ${err.code === 'ENOENT' ? 'no such directory' : printable(err.message, 300)}`);
  };
  let capture;
  let items;
  // Snapshots' and screenshots' blobs, read from the server that serves them.
  let blob = null;
  if (file != null) {
    capture = await captureOfFile(file).catch(unreadable);
    // Only what reading the file throws is the file's: a failure to write is --out's.
    items = (async function* () {
      try {
        yield* harItems(createReadStream(file));
      } catch (err) {
        unreadable(err);
      }
    })();
    say(`reading ${plain(file, 1000)}`);
  } else {
    if (!client.secret) fail('NETCAPTURE_SECRET is not set; --file <path.har> exports a HAR without a server');
    const project = await client.projectOf(id);
    capture = await rowOf(client, project, id);
    const reader = createReader({ client, cache: null, rules: parseRules('') });
    if (await reader.servesBlobs()) blob = (digest, bytes) => reader.blobBytes(id, project, digest, bytes);
    const requests = Number.isSafeInteger(capture.entries) ? `${counted(capture.entries, 'request')} ` : '';
    items = reader.items(capture, project, {
      // Every body stored as a blob reference, whatever its type.
      bodies: blobBodies,
      onStart: ({ via, chunks }) => say(via === 'chunks' ? `reading ${requests}in ${counted(chunks, 'chunk')}` : `reading ${requests}through the HAR download`),
    });
  }

  const partial = path ? `${path}.partial-${process.pid}` : null;
  const opened = partial ? await fileSink(partial).catch(unwritable) : streamSink(process.stdout);
  const sink = {
    write: (bytes) => opened.write(bytes).catch(unwritable),
    ...(opened.writeAt ? { writeAt: (bytes, at) => opened.writeAt(bytes, at).catch(unwritable) } : {}),
    close: () => opened.close().catch(unwritable),
  };
  const writer = await createWaczWriter({ sink, capture, secrets, events, software: `netcapture ${VERSION}`, created: createdAt(), blob });
  let summary;
  try {
    for await (const item of items) {
      if (item.kind === 'entry') await writer.entry(item.value, item.n);
      else if (item.kind === 'page') writer.page(item.value);
      else if (item.kind === 'event') await writer.event(item.value);
    }
    summary = await writer.finish();
    await sink.close();
    if (partial) await rename(partial, path).catch(unwritable);
  } catch (err) {
    await writer.abort();
    await opened.close().catch(() => {});
    if (partial) await rm(partial, { force: true });
    throw err;
  }
  for (const line of summaryLines(summary, { out: path ?? '-', secrets, events, unread: file != null ? 'file' : 'server' })) say(line);
}
