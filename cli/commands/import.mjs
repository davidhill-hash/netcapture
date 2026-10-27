// `netcapture import`: uploads a HAR file produced elsewhere (for example a
// DevTools export, or a HAR a netcapture server wrote) so that it can be
// read with the same commands as a recorded capture.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { gzipSync } from 'node:zlib';

import { PROTOCOL_VERSION, fail, fetchIdle } from '../lib/client.mjs';

export async function importFile({ client, flag }, file) {
  const har = JSON.parse(readFileSync(file, 'utf8'));
  const entries = har?.log?.entries;
  if (!Array.isArray(entries)) fail(`${file} does not look like a HAR (no log.entries)`);

  const project = flag('project') || process.env.NETCAPTURE_PROJECT || 'default';
  const label = flag('label', basename(file).replace(/\.har$/i, ''));
  const stamp = (entries[0]?.startedDateTime || new Date().toISOString())
    .replace(/[-:]/g, '')
    .replace(/\..+/, '')
    .replace('T', '-');
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const id = `${stamp}-imported-${slug || 'har'}`;

  // Handshake before sending anything, as the recorder does, to learn the
  // server's chunk limit and features. Best effort: a server that does not
  // answer keeps the conservative default below, and is sent no feature.
  let target = 1_500_000;
  let features = [];
  try {
    const caps = await (await fetchIdle(`${client.base}/api/ingest`, {}, { what: '/api/ingest' })).json();
    if (Number(caps.maxChunkBytes) > 0) target = Math.min(target, Number(caps.maxChunkBytes));
    if (Array.isArray(caps.features)) features = caps.features;
    if (Number(caps.protocol) && Number(caps.protocol) !== PROTOCOL_VERSION) {
      console.error(`warning: server protocol is ${caps.protocol}, this CLI implements ${PROTOCOL_VERSION}`);
    }
  } catch {
    /* not fatal: the POSTs below report what is wrong */
  }

  /**
   * Resolves to the server's reply, `{}` when it is not JSON, or to null on a
   * 413 so the caller can send less.
   */
  const post = async (payload) => {
    const res = await fetch(`${client.base}/api/ingest`, {
      method: 'POST',
      headers: {
        ...client.auth,
        'content-type': 'application/octet-stream',
        'x-netcapture-encoding': 'gzip',
        'x-netcapture-protocol': String(PROTOCOL_VERSION),
      },
      body: gzipSync(JSON.stringify(payload)),
    });
    // Any 413 counts, JSON body or not: a proxy in front of the server can
    // refuse a body itself and will not answer in the protocol's format.
    if (res.status === 413) return null;
    if (!res.ok) fail(`${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json().catch(() => ({}));
  };

  // A HAR that a netcapture server wrote carries its capture's metadata, and
  // with it the policy it was recorded under, which the new capture keeps on
  // a server that lists the policy feature.
  const policy = har.log._capture?.policy;
  const keepPolicy = features.includes('policy') && policy !== null && typeof policy === 'object' && !Array.isArray(policy);

  await post({
    op: 'start',
    captureId: id,
    project,
    label,
    startedAt: entries[0]?.startedDateTime || new Date().toISOString(),
    userAgent: har.log.browser?.name
      ? `${har.log.browser.name} ${har.log.browser.version ?? ''}`
      : 'imported',
    scope: 'imported',
    bodies: 'as-recorded',
    ...(keepPolicy ? { policy } : {}),
  });

  // A HAR that a netcapture server wrote also carries the capture's page
  // activity, `log._events`, which goes to a server that lists the events
  // feature, on chunks of their own after the entries' chunks. A server
  // without the feature is sent none, and the file's events are not imported.
  const events = Array.isArray(har.log._events) ? har.log._events : [];
  const sendEvents = events.length > 0 && features.includes('events');
  if (events.length && !sendEvents) {
    console.error(
      `note: this server does not store page activity (no "events" feature), so the file's ${events.length} events are not imported`,
    );
  }

  // Same chunking rule as the extension: whole entries, about 1.5 MB of JSON at
  // a time or the smaller maxChunkBytes the server asked for, so no single
  // request approaches the body limit. Events are cut the same way.
  let seq = 0;
  let stored = 0;
  let eventsRefused = false;
  const pages = har.log.pages ?? [];
  const send = async (field, batch) => {
    if (!batch.length || eventsRefused) return;
    const reply = await post({
      op: 'chunk',
      captureId: id,
      project,
      seq: seq + 1,
      entries: field === 'entries' ? batch : [],
      pages: seq === 0 ? pages : [],
      ...(field === 'events' ? { events: batch } : {}),
    });
    if (!reply) {
      // Too large for this server: split the batch and retry. A batch of one
      // cannot be split further, so report it rather than loop.
      if (batch.length === 1) {
        const what = field === 'entries' ? `request ${batch[0]?.request?.url ?? '?'}` : `event ${batch[0]?.id ?? '?'}`;
        fail(`\n${what} is larger than this server accepts in one chunk`);
      }
      const half = Math.ceil(batch.length / 2);
      await send(field, batch.slice(0, half));
      await send(field, batch.slice(half));
      return;
    }
    seq += 1;
    process.stdout.write(`\r  ${seq} chunks uploaded   `);
    if (field !== 'events') return;
    // The reply counts the events stored. A reply without a count equal to
    // the number sent is from a server that did not keep them, as when its
    // operator turned the feature off after the handshake: it is sent no
    // more, as the extension does (docs/protocol.md, events).
    if (reply.events === batch.length) {
      stored += batch.length;
      return;
    }
    eventsRefused = true;
    const counted = typeof reply.events === 'number' ? `counted ${reply.events} of ${batch.length}` : 'had no events count';
    console.error(
      `\nwarning: the server did not store the events it was sent (its reply ${counted}), ` +
        `so ${events.length - stored} of the file's ${events.length} events are not imported`,
    );
  };
  const upload = async (field, items) => {
    let batch = [];
    let bytes = 0;
    for (const item of items) {
      batch.push(item);
      bytes += JSON.stringify(item ?? null).length;
      if (bytes >= target) {
        await send(field, batch);
        batch = [];
        bytes = 0;
      }
    }
    await send(field, batch);
  };
  await upload('entries', entries);
  if (sendEvents) await upload('events', events);
  // The finish gives the file's number of events even when some were not
  // stored, so that a reader comparing it with what is stored sees the gap.
  await post({
    op: 'finish',
    captureId: id,
    project,
    endedAt: new Date().toISOString(),
    entries: entries.length,
    chunks: seq,
    ...(sendEvents ? { events: events.length } : {}),
  });
  console.log(`\n${id}  [${project}]  ${entries.length} requests${sendEvents ? `  ${stored} events` : ''}`);
}
