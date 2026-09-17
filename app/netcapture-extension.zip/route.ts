// GET /netcapture-extension.zip — the browser extension, configured for this
// server. Unauthenticated: the archive contains no secret.

import { extensionArchive, publicBase } from '../../lib/extension-zip';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  try {
    const archive = await extensionArchive(publicBase(req.headers));
    return new Response(new Uint8Array(archive.data), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="netcapture-extension.zip"',
        'Content-Length': String(archive.data.length),
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    console.error('[extension]', err);
    return Response.json({ error: 'extension archive unavailable' }, { status: 500 });
  }
}
