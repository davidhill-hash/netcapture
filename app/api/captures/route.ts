// The capture index, newest first, and with the blobs feature the blobs of
// a project. Every request carries the secret in its header.
//
//   GET    /api/captures[?project=…][&limit=…][&before=<id>]   list captures
//   GET    /api/captures?view=projects                        list projects
//   DELETE /api/captures?id=…[&project=…]                     delete one
//   GET    /api/captures?view=blobs[&project=…][&limit=…][&cursor=…]   one page of a walk of blobs, every project's or one's
//   DELETE /api/captures?view=blobs&project=…                 begin a sweep of a project
//   DELETE /api/captures?view=blobs&project=…&sweep=…         remove the blobs a body names, if nothing was written since

import { blobsAdvertised } from '../../../lib/features';
import { RESPONSE_HEADERS } from '../../../lib/protocol';
import { authorized, DEFAULT_PROJECT, safeName, store, StorageBusy } from '../../../lib/store';
import {
  beginSweep,
  blobsPage,
  blobTotalsPage,
  cursorOf,
  limitOf,
  removeSwept,
  SWEEP_BATCH,
  sweepBody,
  sweepIdOf,
  sweepIntact,
  walkProof,
  WRITTEN_RETRY_AFTER,
} from '../../../lib/sweep';
import { forgetCapture } from '../../../lib/view';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const refused = (error: string) => Response.json({ error }, { status: 400, headers: RESPONSE_HEADERS });

/**
 * Vercel Blob's rate limit, met by a page or a sweep, as the ingest route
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

/** A sweep whose mark is gone: something was written to its project, and it removes nothing more. */
const writtenDuringSweep = () =>
  Response.json(
    { error: 'project written during sweep', retryAfter: WRITTEN_RETRY_AFTER },
    { status: 409, headers: { ...RESPONSE_HEADERS, 'Retry-After': String(WRITTEN_RETRY_AFTER) } },
  );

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
  const sweep = params.has('sweep') ? sweepIdOf(params.get('sweep')!) : null;
  if (params.has('sweep') && (!sweep || !project)) return refused('bad sweep');
  const walk = cursorOf(params.get('cursor'), project, sweep);
  if (!walk) return refused('bad cursor');
  try {
    // The walk of a sweep: said as soon as it is known that it was for nothing.
    if (sweep && project && !(await sweepIntact(store, project, sweep))) return writtenDuringSweep();
    const page = project ? await blobsPage(store, project, walk, limit, sweep) : await blobTotalsPage(store, walk, limit);
    return Response.json(page, { headers: RESPONSE_HEADERS });
  } catch (err) {
    return failed(err, 'blob report');
  }
}

/**
 * A sweep, one bounded request at a time (lib/sweep.ts). With no `sweep`, it
 * begins one: it stores the mark every operation that can add a reference
 * removes, and answers its id. With one, it removes the blobs the body names,
 * which the client found no capture refers to in a whole walk of the sweep,
 * if the mark is still there, or answers 409 and removes nothing. The project is never a default: a sweep removes
 * blobs, of the project it names.
 */
async function sweep(req: Request, params: URLSearchParams): Promise<Response> {
  const project = safeName(params.get('project'));
  if (!project) return refused('a sweep needs a project');
  try {
    if (!params.has('sweep')) return Response.json({ ok: true, sweep: await beginSweep(store, project) }, { headers: RESPONSE_HEADERS });
    const id = sweepIdOf(params.get('sweep')!);
    if (!id) return refused('bad sweep');
    const body = sweepBody(await req.json().catch(() => null));
    if (!body) return refused(`a removal needs digests, a list of at most ${SWEEP_BATCH} sha256 digests`);
    if (body.walked !== walkProof(project, id)) return refused("a removal needs the `walked` that the last page of its sweep's walk gave");
    const removed = await removeSwept(store, project, id, body.digests, body.last);
    return removed ? Response.json({ ok: true, removed }, { headers: RESPONSE_HEADERS }) : writtenDuringSweep();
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
  if (params.get('view') === 'blobs' && blobsAdvertised()) return sweep(req, params);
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
