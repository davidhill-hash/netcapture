// The capture index, newest first, and with the blobs feature the blobs of
// a project. Every request carries the secret in its header.
//
//   GET    /api/captures[?project=…][&limit=…][&before=<id>]   list captures
//   GET    /api/captures?view=projects                        list projects
//   DELETE /api/captures?id=…[&project=…]                     delete one
//   GET    /api/captures?view=blobs[&project=…][&limit=…][&cursor=…]   one page of a walk of blobs, every project's or one's
//   DELETE /api/captures?view=blobs&project=…[&grace=…]       sweep a project's unreferenced blobs

import { blobsAdvertised } from '../../../lib/features';
import { RESPONSE_HEADERS } from '../../../lib/protocol';
import { authorized, DEFAULT_PROJECT, safeName, store, StorageBusy } from '../../../lib/store';
import { blobsPage, blobTotalsPage, cursorOf, graceOf, limitOf, sweepBlobs, WRITTEN_RETRY_AFTER } from '../../../lib/sweep';
import { forgetCapture } from '../../../lib/view';

export const dynamic = 'force-dynamic';
// A sweep and a report read every refs file of a project, as many as the
// project's captures have seqs: the time a download is given. `netcapture
// gc` waits longer than this for one (REPORT_IDLE_MS in cli/commands/gc.mjs).
export const maxDuration = 300;

const refused = (error: string) => Response.json({ error }, { status: 400, headers: RESPONSE_HEADERS });

/**
 * Vercel Blob's rate limit, met by a report or a sweep, as the ingest route
 * answers it while the server offers blobs: 503, and when to come back.
 * Any other failure is a 502 that names what failed.
 */
function failed(err: unknown, what: string): Response {
  if (err instanceof StorageBusy) {
    const retryAfter = Math.max(1, Math.ceil(err.retryAfter));
    return Response.json(
      { error: 'storage is busy', retryAfter },
      { status: 503, headers: { ...RESPONSE_HEADERS, 'Retry-After': String(retryAfter) } },
    );
  }
  console.error(`[captures] ${what}`, err);
  return Response.json({ error: `${what} failed` }, { status: 502, headers: RESPONSE_HEADERS });
}

/**
 * The blobs feature's report, a page at a time: with a project, its blobs
 * and then the references its captures keep, for a client to join; without
 * one, every project that has blobs, with how many and their size, projects
 * that have no capture left included. Removes nothing.
 */
async function reportBlobs(params: URLSearchParams): Promise<Response> {
  const limit = limitOf(params.get('limit'));
  if (limit === null) return refused('limit must be an integer of 1 or more');
  const named = params.has('project');
  const project = named ? safeName(params.get('project')) : null;
  if (named && !project) return refused('bad project');
  const walk = cursorOf(params.get('cursor'), project);
  if (!walk) return refused('bad cursor');
  try {
    const page = project ? await blobsPage(store, project, walk, limit) : await blobTotalsPage(store, walk, limit);
    return Response.json(page, { headers: RESPONSE_HEADERS });
  } catch (err) {
    return failed(err, 'blob report');
  }
}

/**
 * The sweep: removes the project's blobs that none of its captures refers
 * to and that were uploaded more than `grace` seconds ago, a day unless it
 * says, at most SWEEP_LIMIT of them, with `more: true` when it left some for
 * the next, or 409 and nothing removed when the project was written while it
 * ran (lib/sweep.ts). The project is never a default: a sweep removes
 * blobs, of the project it names.
 */
async function sweep(params: URLSearchParams): Promise<Response> {
  const project = safeName(params.get('project'));
  if (!project) return refused('a sweep needs a project');
  const grace = graceOf(params.get('grace'));
  if (grace === null) return refused('grace must be a number of seconds, 0 or more');
  try {
    const outcome = await sweepBlobs(store, project, grace);
    if (outcome.written) {
      return Response.json(
        { error: 'project written during sweep', retryAfter: WRITTEN_RETRY_AFTER },
        { status: 409, headers: { ...RESPONSE_HEADERS, 'Retry-After': String(WRITTEN_RETRY_AFTER) } },
      );
    }
    const { removed, bytes, kept, keptBytes, more } = outcome;
    return Response.json({ ok: true, removed, bytes, kept, keptBytes, ...(more ? { more: true } : {}) }, { headers: RESPONSE_HEADERS });
  } catch (err) {
    return failed(err, 'sweep');
  }
}

export async function GET(req: Request): Promise<Response> {
  if (!authorized(req)) {
    return Response.json({ error: 'unauthorized' }, { status: 401, headers: RESPONSE_HEADERS });
  }
  const params = new URL(req.url).searchParams;
  // Without the feature, a view this route does not know: the listing.
  if (params.get('view') === 'blobs' && blobsAdvertised()) return reportBlobs(params);
  // Projects are derived from the stored objects; there is no registry.
  if (params.get('view') === 'projects') {
    try {
      return Response.json({ projects: await store.listProjects() }, { headers: RESPONSE_HEADERS });
    } catch (err) {
      console.error('[captures] projects', err);
      return Response.json({ error: 'list failed' }, { status: 502, headers: RESPONSE_HEADERS });
    }
  }
  const limit = Math.min(200, Number(params.get('limit')) || 50);
  // No ?project= lists across every project.
  const project = params.get('project') ? safeName(params.get('project')) : null;
  if (params.get('project') && !project) {
    return Response.json({ error: 'bad project' }, { status: 400, headers: RESPONSE_HEADERS });
  }
  // `before` is a cursor rather than an offset: captures arrive while a client
  // pages, which would shift every offset.
  const before = params.get('before') ? safeName(params.get('before')) : null;
  if (params.get('before') && !before) {
    return Response.json({ error: 'bad before' }, { status: 400, headers: RESPONSE_HEADERS });
  }
  try {
    const captures = await store.listCaptures(project, limit, before);
    return Response.json(
      {
        captures: captures.map((c) => ({
          ...c,
          har: `/api/captures/${c.id}?project=${c.project}`,
          index: `/api/captures/${c.id}?project=${c.project}&view=index`,
        })),
      },
      { headers: RESPONSE_HEADERS },
    );
  } catch (err) {
    console.error('[captures] list', err);
    return Response.json({ error: 'list failed' }, { status: 502, headers: RESPONSE_HEADERS });
  }
}

export async function DELETE(req: Request): Promise<Response> {
  if (!authorized(req)) {
    return Response.json({ error: 'unauthorized' }, { status: 401, headers: RESPONSE_HEADERS });
  }
  const params = new URL(req.url).searchParams;
  // Without the feature, a delete like any other, which names no capture: 400.
  if (params.get('view') === 'blobs' && blobsAdvertised()) return sweep(params);
  const id = safeName(params.get('id'));
  const project = safeName(params.get('project'), DEFAULT_PROJECT);
  if (!id || !project) return Response.json({ error: 'bad id' }, { status: 400, headers: RESPONSE_HEADERS });
  try {
    const removed = await store.deleteCapture(project, id);
    forgetCapture(project, id);
    return Response.json({ ok: true, removed }, { headers: RESPONSE_HEADERS });
  } catch (err) {
    console.error('[captures] delete', err);
    return Response.json({ error: 'delete failed' }, { status: 502, headers: RESPONSE_HEADERS });
  }
}
