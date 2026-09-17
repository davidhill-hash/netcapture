// The capture index, newest first.
//
//   GET    /api/captures?key=…[&project=…][&limit=…][&before=<id>]   list captures
//   GET    /api/captures?key=…&view=projects                        list projects
//   DELETE /api/captures?key=…&id=…[&project=…]                     delete one

import { RESPONSE_HEADERS } from '../../../lib/protocol';
import { authorized, DEFAULT_PROJECT, safeName, store } from '../../../lib/store';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(req: Request): Promise<Response> {
  if (!authorized(req)) {
    return Response.json({ error: 'unauthorized' }, { status: 401, headers: RESPONSE_HEADERS });
  }
  const params = new URL(req.url).searchParams;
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
  const id = safeName(params.get('id'));
  const project = safeName(params.get('project'), DEFAULT_PROJECT);
  if (!id || !project) return Response.json({ error: 'bad id' }, { status: 400, headers: RESPONSE_HEADERS });
  try {
    const removed = await store.deleteCapture(project, id);
    return Response.json({ ok: true, removed }, { headers: RESPONSE_HEADERS });
  } catch (err) {
    console.error('[captures] delete', err);
    return Response.json({ error: 'delete failed' }, { status: 502, headers: RESPONSE_HEADERS });
  }
}
