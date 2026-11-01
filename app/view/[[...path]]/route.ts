// GET /view/<token>/s/<hex>, /b/<hex>.<ext> and /w/<scheme>/<host><path>:
// what the snapshot viewer's frame loads of the one snapshot event its
// token names, and nothing else (lib/view.ts, design 10.3). The
// application's only, and not part of the protocol. Every path under
// /view that reaches a route comes here, what is not one of those refused
// with the viewer's headers, so that no page of the application is ever
// served there. Next.js answers some requests itself first, none of them
// with anything of a snapshot: it redirects a path with // or a last /, and
// refuses another method or a path it cannot decode. The path is read from
// the request's URL as it was sent, not from the route's parameters, which
// Next.js decodes: a query the resource layout writes as %3F is part of it.

import { blobsAdvertised, eventsAdvertised } from '../../../lib/features';
import { store } from '../../../lib/store';
import { viewResponse } from '../../../lib/view';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(req: Request): Promise<Response> {
  return viewResponse(req, { store, secret: process.env.NETCAPTURE_SECRET, serves: eventsAdvertised() && blobsAdvertised() });
}
