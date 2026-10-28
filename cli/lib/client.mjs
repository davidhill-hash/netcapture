// The netcapture server, as the commands of `netcapture` reach it: the read
// API with the secret, the unauthenticated handshake, and the lookup of the
// project a capture id belongs to (docs/protocol.md).
//
// A request the server refuses, an id no project holds, and the other
// failures a person must act on throw a CliError, whose message the CLI
// prints as it is before it exits with status 1 (see fail()).

import { printable } from './events.mjs';

export const PROTOCOL_VERSION = 1;

/** A failure the CLI reports with its message alone, and exit status 1. */
export class CliError extends Error {}

/** Stop the command: the CLI prints `message` on stderr and exits 1. */
export function fail(message) {
  throw new CliError(message);
}

/** A request given up because the server sent nothing for too long (see fetchIdle()). */
export class StalledError extends CliError {}

/** How long a request waits for the server to send something, before it is given up. */
export const IDLE_MS = 60_000;

/**
 * fetch(), given up when the server sends nothing for `idleMs` while it is
 * waited for: the response's head, or, while its body is read, the next
 * piece of it. Its promise, or the read of its body, then rejects with a
 * StalledError that names `what`; a server that never answers, or stops
 * halfway through a body, would otherwise keep the CLI waiting for ever.
 * The time a reader of the body takes between two pieces is not counted.
 * `init.signal` stops it as fetch() is stopped.
 */
export async function fetchIdle(url, init = {}, { idleMs = IDLE_MS, what = url } = {}) {
  const controller = new AbortController();
  const stalled = new StalledError(`the server sent nothing for ${idleMs / 1000} seconds: ${printable(what, 300)}`);
  const waiting = () => setTimeout(() => controller.abort(stalled), idleMs);
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  let timer = waiting();
  let res;
  try {
    res = await fetch(url, { ...init, signal });
  } catch (err) {
    throw controller.signal.aborted ? stalled : err;
  } finally {
    clearTimeout(timer);
  }
  if (!res.body) return res;
  const pieces = res.body.getReader();
  const body = new ReadableStream(
    {
      async pull(out) {
        timer = waiting();
        let step;
        try {
          step = await pieces.read();
        } catch (err) {
          throw controller.signal.aborted ? stalled : err;
        } finally {
          clearTimeout(timer);
        }
        if (step.done) out.close();
        else out.enqueue(step.value);
      },
      cancel: (reason) => pieces.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/**
 * The JSON of the response `res` to `path`. A server's bytes, which a
 * terminal would run as escapes, are never quoted: what is not JSON is said
 * by where it came from, as JSON.parse's own message would quote it.
 */
export async function jsonOf(res, path) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return fail(`the server's answer to ${printable(path, 300)} is not JSON`);
  }
}

/** A refusal of the server, its status and the start of its answer, printed escaped. */
export async function refused(res) {
  return fail(`${res.status} ${printable(res.statusText, 80)}: ${printable(await res.text(), 300)}`);
}

/** The path of a capture's read route, with its project and further query (`&view=…`). */
export const withProject = (id, project, extra = '') =>
  `/api/captures/${encodeURIComponent(id)}?project=${encodeURIComponent(project)}${extra}`;

/** The largest page a server returns from a listing. */
const PAGE = 200;

/** How many entries a command reads at once, as for the segments of a live channel. */
const ENTRY_READS = 6;

/** `fn` of each of `items`, at most `limit` at a time, in their order. */
async function eachLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * A client of the server at `base`, which sends `secret` in a header, never
 * in the URL. The protocol also accepts ?key= so a capture can be opened by
 * hand, but URLs are written to access logs, and this secret grants access
 * to every capture the server holds. `flag` is the command line's, for
 * --project.
 */
export function createClient({ base, secret, flag }) {
  const auth = { 'x-netcapture-secret': secret ?? '' };

  /** A request of the read API, with the secret; `idleMs` as for fetchIdle(). A refusal stops the command. */
  async function api(path, init = {}, { idleMs = IDLE_MS } = {}) {
    const res = await fetchIdle(`${base}${path}`, { ...init, headers: auth }, { what: path, idleMs });
    if (!res.ok) await refused(res);
    return res;
  }

  async function captures(project, { limit = null, before = null } = {}) {
    const query = new URLSearchParams();
    if (project) query.set('project', project);
    if (limit) query.set('limit', String(limit));
    if (before) query.set('before', before);
    const path = `/api/captures${query.size ? `?${query}` : ''}`;
    const { captures: rows } = await jsonOf(await api(path), path);
    return rows;
  }

  /**
   * Look for one id in one project, in a single request whatever the capture's
   * age.
   *
   * The cursor is placed just above the id and one row is requested: if the
   * project holds the id, it is the first row below the cursor. `-` is the lowest
   * character a name may contain, so nothing valid sorts between `id` and `id-`.
   */
  async function findIn(project, id) {
    if (id.length < 120) {
      const [first] = await captures(project, { limit: 1, before: `${id}-` });
      return first?.id === id ? first : null;
    }
    // An id at the 120-character name limit has no room for the cursor suffix,
    // so page through the project instead.
    for (let before = null; ; ) {
      const rows = await captures(project, { limit: PAGE, before });
      const hit = rows.find((c) => c.id === id);
      if (hit || rows.length < PAGE || rows[rows.length - 1].id < id) return hit ?? null;
      before = rows[rows.length - 1].id;
    }
  }

  /**
   * Work out which project a capture id belongs to.
   *
   * Every read route needs the project, and the listing already records it, so it
   * is looked up rather than required on the command line. --project skips the
   * lookup, and settles the case of the same id in two projects.
   *
   * Listing the newest page answers almost every lookup in one request. For an
   * older id this goes project by project, paging backwards with ?before= until
   * it has passed where the id would sort. Ids lead with a timestamp, so that
   * point is known without reading to the end.
   */
  async function projectOf(id) {
    const explicit = flag('project');
    if (explicit) return explicit;

    const recent = await captures(null, { limit: PAGE });
    const matches = recent.filter((c) => c.id === id);
    const beyondRecent = recent.length === PAGE && recent[recent.length - 1].id > id;

    if (!matches.length && beyondRecent) {
      const { projects: all } = await jsonOf(await api('/api/captures?view=projects'), '/api/captures?view=projects');
      for (const { project } of all) {
        const hit = await findIn(project, id);
        if (hit) matches.push(hit);
      }
    }

    if (!matches.length) fail(`no capture called ${id}. \`netcapture list\` shows what there is; pass --project if you know it.`);
    if (matches.length > 1) fail(`${id} exists in more than one project (${matches.map((m) => m.project).join(', ')}). Pass --project <name>.`);
    return matches[0].project;
  }

  /**
   * Entry `n` of capture `id` in `project` (view=entry), with its bodies: a
   * server with the blobs feature puts back those its blobs hold.
   */
  async function entry(id, project, n) {
    const path = withProject(id, project, `&view=entry&n=${n}`);
    return (await jsonOf(await api(path), path)).entry;
  }

  /**
   * The entries `ns` of capture `id` in `project`, in their order, read at
   * most ENTRY_READS at a time; `known` maps the n of an entry already read
   * to it.
   */
  function entries(id, project, ns, known = new Map()) {
    return eachLimited(ns, ENTRY_READS, (n) => (known.has(n) ? known.get(n) : entry(id, project, n)));
  }

  /**
   * What the server answers at GET /api/ingest, unauthenticated: its
   * capabilities, or null when it does not say.
   */
  async function capabilities() {
    try {
      const res = await fetchIdle(`${base}/api/ingest`, {}, { what: '/api/ingest' });
      const caps = res.ok ? await res.json() : null;
      return caps && typeof caps === 'object' && !Array.isArray(caps) ? caps : null;
    } catch {
      return null;
    }
  }

  /**
   * Stop unless the server stores page activity: it lists the events feature,
   * and the views that read it. A server that does not would answer those
   * views with the whole HAR (docs/protocol.md).
   */
  async function requireEvents() {
    const caps = await capabilities();
    const listed = (key) => Array.isArray(caps?.[key]) && caps[key];
    if (listed('features') && caps.features.includes('events') && listed('views') && caps.views.includes('events') && caps.views.includes('event')) return;
    fail('this server does not store page activity (no "events" feature)');
  }

  return { base, secret, auth, api, captures, projectOf, entry, entries, capabilities, requireEvents };
}
