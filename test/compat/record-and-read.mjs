// The recording both browser compatibility scenarios make: one extension,
// one server, from different releases. A page that fetches JSON and posts,
// pushed as one chunk; a page with a WebSocket; Stop. Then the capture is
// read back with this checkout's CLI, and every count must agree.

import { normaliseEntries } from '../../cli/lib/normalise.mjs';
import * as h from '../e2e/lib/index.mjs';

export async function recordAndRead(t, { ext, browser, site, server, label, project = 'acme-shop' }) {
  await ext.setSettings({ serverBase: server.url, ingestSecret: h.SECRET, project });
  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);
  const started = await ext.startCapture({ label, project });
  const captureId = started.state.captureId;
  t.check(
    'Start begins a capture with no error',
    started.state.recording && started.popup.error === null && started.state.uploadEnabled === true,
    `${captureId}, popup "${started.popup.title}"`,
  );
  await ext.waitForAttached([tabId]);

  const token = h.token('compat');
  await page.goto(site.url(`/fetch-page?token=${token}`));
  await h.pageDone(page);
  await ext.waitForEntries(3);
  // This checkout's extension sent a chunk at Start, with the page of the
  // tab open then (a baseline page); release 1.0.0's had none to send.
  const before = await ext.status();
  const pushed = await ext.pushNow();
  t.check(
    'Push now uploads the first page as a chunk',
    pushed.uploaded === 3 && pushed.pending === 0 && pushed.seq === (before.seq ?? 0) + 1 && pushed.lastError === null,
    JSON.stringify({ uploaded: pushed.uploaded, pending: pushed.pending, seq: pushed.seq, lastError: pushed.lastError }),
  );

  // A socket the page closes itself is filed at its close by either release.
  // (One closed by leaving the page is not: Chrome reports no close for it,
  // so it is filed at Stop.)
  const wsToken = h.token('compat-ws');
  await page.goto(site.url(`/ws-timed?token=${wsToken}&frames=3&gap=50`));
  await h.pageDone(page);
  await ext.waitForAllRecorded([`/ws-timed?token=${wsToken}`, `/ws?token=${wsToken}`], { server });
  const stopped = await ext.stopCapture();
  const st = stopped.state;
  t.check(
    'Stop uploads everything, with no error',
    st.pending === 0 && st.lastError === null && st.uploaded === st.entries && st.seq === pushed.seq + 1 && (await ext.queueCounts()).entries === 0,
    JSON.stringify({ entries: st.entries, uploaded: st.uploaded, pending: st.pending, seq: st.seq, lastError: st.lastError }),
  );

  const listed = h.parseList(await h.cli(['list', '--project', project], { url: server.url })).filter((r) => r.id === captureId);
  t.check(
    'cli list shows the capture, finished, with every request',
    listed.length === 1 && !listed[0].recording && listed[0].requests === st.uploaded && listed[0].label === label,
    JSON.stringify(listed),
  );
  const index = h.parseIndex(await h.cli(['index', captureId], { url: server.url }));
  const items = index.find((r) => r.url.includes(`/api/items.json?token=${token}`));
  const socket = index.find((r) => r.url.startsWith('ws://') && r.url.includes(`token=${wsToken}`));
  t.check(
    'cli index lists every request, the JSON and the socket among them',
    index.length === st.uploaded && items?.status === '200' && items.hasBody && socket?.status === '101',
    `${index.length} rows`,
  );
  if (items) {
    const entry = JSON.parse(await h.cli(['entry', captureId, String(items.n)], { url: server.url }));
    t.check('cli entry has the response body', JSON.parse(entry.response.content.text).token === token, entry.response.content.text?.slice(0, 80));
  }
  const har = await h.cliGetHar(captureId, { url: server.url, project });
  // One entry for the socket from release 1.0.0's extension; a handshake
  // entry and segments from this checkout's, which readers join into one.
  const ws = normaliseEntries(har.log.entries).find((e) => e.request.url.includes(`token=${wsToken}`) && e._resourceType === 'WebSocket');
  t.check(
    'cli get writes a HAR with every entry, the socket with its frames',
    har.log.version === '1.2' &&
      har.log._capture.status === 'finished' &&
      har.log.entries.length === st.uploaded &&
      ws?._webSocketMessages?.length === 6,
    `${har.log.entries.length} entries, ${har.log._capture.status}, socket frames ${ws?._webSocketMessages?.length}`,
  );
  return { captureId, har };
}
