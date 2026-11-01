// GET /view-token?project=&id=&seq=&event=, with the secret: a token for
// the snapshot viewer to show one snapshot event with (lib/view.ts, design
// 10.3). The application's only, and not part of the protocol.

import { blobsAdvertised, eventsAdvertised } from '../../lib/features';
import { authorized, store } from '../../lib/store';
import { configuredViewOrigin, viewTokenResponse } from '../../lib/view';

export const dynamic = 'force-dynamic';
export const maxDuration = 15;

export async function GET(req: Request): Promise<Response> {
  return viewTokenResponse(req, {
    store,
    secret: process.env.NETCAPTURE_SECRET,
    serves: eventsAdvertised() && blobsAdvertised(),
    authorized: authorized(req),
    viewOrigin: configuredViewOrigin(),
  });
}
