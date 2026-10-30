// What the web UI's Snapshots tab reads of a capture
// (app/captures/snapshot-view.ts): whether the tab is shown, its rows, what
// a page wrote in them escaped, and a snapshot's folder as the ZIP Download
// folder saves, the same files `netcapture snapshot --out` writes.
//
//   node lib/tests/snapshot-view.test.mjs
//
// The TypeScript runs as it is, as in timeline-view.test.mjs.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(`snapshot view: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`);
  process.exit(1);
}
nodeModule.registerHooks({
  resolve(specifier, context, next) {
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const view = await import('../../app/captures/snapshot-view.ts');
const { buildSnapshotFolder } = await import('../../cli/lib/snapshot-folder.mjs');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const T = Date.UTC(2026, 9, 29, 10, 15, 22, 140);
const rows = [
  { n: 4, kind: 'snapshot', t: T + 4000, tab: 3, reason: 'stop', title: 'Admin', nodes: 10, bytes: 2000 },
  { n: 2, kind: 'snapshot', t: T, tab: 3, reason: 'action', of: 'q7.1', title: 'Evil \u001b[31mred\u001b[0m ‮', url: 'https://blog.example.com/admin', nodes: 5210, bytes: 412233, missing: 3, truncated: 'time' },
  { n: 3, kind: 'screenshot', t: T + 10, tab: 3, reason: 'action', of: 'q7.1' },
  { n: 5, kind: 'snapshot', t: T + 5000, tab: 3, reason: 'action', skipped: 'rate' },
  { n: 1, kind: 'click', t: T - 100, tab: 3 },
];
check('the tab shows for a capture whose policy records snapshots, or whose events hold one, and not without the events views', () => {
  assert.equal(view.hasSnapshots({ policy: { snapshots: true } }, []), true);
  assert.equal(view.hasSnapshots({ policy: { snapshots: false } }, rows), true);
  assert.equal(view.hasSnapshots({ policy: { actions: true } }, [rows[4]]), false);
  assert.equal(view.hasSnapshots({ policy: { snapshots: true } }, null), false);
});
check('its rows are the snapshots in time, with the screenshot of the same trigger, and what a page wrote escaped', () => {
  const list = view.snapshotRows(rows);
  assert.deepEqual(list.map((r) => [r.n, r.reason, r.screenshot, r.skipped, r.truncated, r.missing]), [
    [2, 'action', true, null, 'time', 3],
    [4, 'stop', false, null, null, 0],
    [5, 'action', false, 'rate', null, 0],
  ]);
  assert.equal(list[0].at, '10:15:22.140');
  assert.ok(!/[\u001b‮]/.test(list[0].title), list[0].title);
});
check('a row says what asks for its token, its seq and its event id, and one that was not taken, or has neither, has none', () => {
  const list = view.snapshotRows([
    { n: 1, seq: 4, id: 'q7.33', kind: 'snapshot', t: T },
    { n: 2, seq: 4, kind: 'snapshot', t: T + 1 },
    { n: 3, id: 'q7.34', kind: 'snapshot', t: T + 2 },
    { n: 4, seq: 4, id: 'q7.35', kind: 'snapshot', t: T + 3, skipped: 'rate' },
    { n: 5, seq: 1.5, id: 'q7.36', kind: 'snapshot', t: T + 4 },
  ]);
  assert.deepEqual(list.map((r) => r.view), [{ seq: 4, event: 'q7.33' }, null, null, null, null]);
});
check('a token is asked for by project, capture, seq and event, each encoded', () => {
  assert.equal(view.viewTokenPath('blog', '20261029-101500-blog-admin', { seq: 4, event: 'q7m2xa.33' }), '/view-token?project=blog&id=20261029-101500-blog-admin&seq=4&event=q7m2xa.33');
  assert.equal(view.viewTokenPath('a b', 'c&d', { seq: 1, event: 'e#1' }), '/view-token?project=a+b&id=c%26d&seq=1&event=e%231');
});
{
  const HEX = 'ab'.repeat(32);
  const T1 = 'eyJhIjoxfQ.q83vEjRWeJCrze8SNFZ4kA';
  const grant = {
    token: T1,
    expires: '2026-10-29T12:15:00.000Z',
    base: `/view/${T1}/`,
    frames: [
      { path: [], url: 'https://blog.example.com/admin', src: `/view/${T1}/s/${HEX}` },
      { path: [0, 1], url: 'https://pay.example.com/\u001b[31mcard', src: `/view/${T1}/s/${'cd'.repeat(32)}` },
    ],
    viewport: { w: 1280, h: 800 },
  };
  check("what the server gave for a token is read as a list of the frames to show, each at its scroll position", () => {
    const read = view.viewGrantOf(grant);
    assert.deepEqual(read.frames.map((f) => [f.path, f.src]), [[[], `/view/${T1}/s/${HEX}#nc-scroll`], [[0, 1], `/view/${T1}/s/${'cd'.repeat(32)}#nc-scroll`]]);
    assert.deepEqual(read.viewport, { w: 1280, h: 800 });
    assert.equal(read.expires, Date.parse(grant.expires));
    const other = view.viewGrantOf({ ...grant, frames: [{ path: [], url: '', src: `https://view.example.com/view/${T1}/s/${HEX}` }], viewport: null });
    assert.equal(other.frames[0].src, `https://view.example.com/view/${T1}/s/${HEX}#nc-scroll`);
    assert.deepEqual(other.viewport, { w: 1280, h: 800 }, 'a snapshot that recorded no viewport is shown at the size of the largest screenshot');
  });
  check('a frame is only ever a document of the viewer: anything else in `src` is dropped, and with no frame left there is no grant', () => {
    for (const src of ['https://evil.example.com/x', 'javascript:alert(1)', `/captures`, `/view/${T1}/w/https/blog.example.com/app.css`, `//evil.example.com/view/${T1}/s/${HEX}`, `/view/../api/s/${HEX}`, `/view/${T1}/s/${HEX}?x`, `/view/${T1}/s/${HEX}#x`, 7, null]) {
      assert.equal(view.viewGrantOf({ ...grant, frames: [{ path: [], url: '', src }] }), null, String(src));
    }
    assert.equal(view.viewGrantOf(null), null);
    assert.equal(view.viewGrantOf({ ...grant, frames: 'x' }), null);
    assert.equal(view.viewGrantOf({ ...grant, expires: 'never' }), null);
    assert.deepEqual(view.viewGrantOf({ ...grant, frames: [grant.frames[0], { path: 'x', url: '', src: 'https://evil.example.com/' }] }).frames.length, 1);
  });
  check('a frame is named by its place and its URL, what a page wrote escaped', () => {
    const [top, card] = view.viewGrantOf(grant).frames;
    assert.equal(view.frameLabel(top), 'Top frame: https://blog.example.com/admin');
    assert.match(view.frameLabel(card), /^Frame 0\.1: https:\/\/pay\.example\.com\//);
    assert.ok(!/\u001b/.test(view.frameLabel(card)), view.frameLabel(card));
    assert.equal(view.frameLabel({ path: [2], url: '', src: '' }), 'Frame 2');
  });
}
check('a snapshot is scaled down to the width it is shown in, never up', () => {
  assert.equal(view.viewScale({ w: 1280, h: 800 }, 640), 0.5);
  assert.equal(view.viewScale({ w: 1280, h: 800 }, 1280), 1);
  assert.equal(view.viewScale({ w: 1280, h: 800 }, 2560), 1);
  assert.equal(view.viewScale({ w: 1280, h: 800 }, 0), 1, 'before the width is known');
});
check('the nearest snapshot or screenshot of an event is itself, or the first of its tab at or after it, one not taken being none', () => {
  const panel = [
    { n: 1, kind: 'click', t: 100, tab: 3 },
    { n: 2, kind: 'snapshot', t: 200, tab: 3 },
    { n: 3, kind: 'screenshot', t: 210, tab: 3 },
    { n: 4, kind: 'snapshot', t: 300, tab: 3, skipped: 'rate' },
    { n: 5, kind: 'screenshot', t: 900, tab: 4 },
    { n: 6, kind: 'click', t: 950, tab: 3 },
  ];
  assert.equal(view.shotFor(panel, panel[0], 'snapshot')?.n, 2);
  assert.equal(view.shotFor(panel, panel[0], 'screenshot')?.n, 3);
  assert.equal(view.shotFor(panel, panel[1], 'snapshot')?.n, 2);
  assert.equal(view.shotFor(panel, panel[3], 'snapshot'), null);
  assert.equal(view.shotFor(panel, panel[5], 'snapshot'), null);
});
check("a screenshot's image is its detail's blob by digest, and what names no blob is none", () => {
  const digest = `sha256:${'ef'.repeat(32)}`;
  assert.equal(view.screenshotDigest({ detail: { image: { mimeType: 'image/webp', _blob: { digest, bytes: 9 } } } }), digest);
  for (const event of [null, {}, { detail: {} }, { detail: { image: { _blob: { digest: '../x' } } } }, { detail: { image: { _blob: null } } }]) assert.equal(view.screenshotDigest(event), null);
});
check('a ZIP is named after its capture and snapshot, with nothing a file name cannot hold', () => {
  assert.equal(view.zipName('20261029-101500-blog-admin', 33), '20261029-101500-blog-admin-e33.zip');
  assert.equal(view.zipName('a/b', 1), 'a_b-e1.zip');
});
const sha = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const doc = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>never</script></body></html>';
const blobs = new Map([[sha(doc), new TextEncoder().encode(doc)]]);
const event = { kind: 'snapshot', url: 'https://blog.example.com/', detail: { doc: { mimeType: 'text/html', _blob: { digest: sha(doc), bytes: doc.length } } } };
const { zip, folder } = await view.snapshotZip(event, async (d) => blobs.get(d) ?? null, '20261029-101500-blog-admin');
const cli = await buildSnapshotFolder(event, { blob: async (d) => blobs.get(d) ?? null, capture: '20261029-101500-blog-admin' });
const digested = await view.digestOf(new TextEncoder().encode(doc));
check("Download folder's ZIP holds the files of the CLI's folder, as bytes it never reads", () => {
  assert.deepEqual(folder.files.map((f) => f.path).sort(), cli.files.map((f) => f.path).sort());
  assert.deepEqual([...zip.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  assert.ok(zip.length > folder.files.reduce((n, f) => n + f.bytes.length, 0));
  assert.equal(digested, sha(doc));
});

// A blob is saved only once checked: a server that no longer serves view=blob
// answers with the whole capture instead, and a page that cannot hash (one
// not in a secure context) cannot tell.
const refusedBy = async (fn) => {
  try {
    await fn();
    return null;
  } catch (err) {
    return String(err.message ?? err);
  }
};
const checkedOk = await view.checkedBlob(new TextEncoder().encode(doc), sha(doc));
const unchecked = await refusedBy(() => view.checkedBlob(new TextEncoder().encode('{"log":{}}'), sha(doc), async () => null));
const wrong = await refusedBy(() => view.checkedBlob(new TextEncoder().encode('{"log":{}}'), sha(doc)));
check('a blob is saved only once its bytes are checked against its digest: one that is not what it says, or that this page cannot hash, is refused', () => {
  assert.equal(new TextDecoder().decode(checkedOk), doc);
  assert.match(String(unchecked), /cannot check/);
  assert.match(String(wrong), /not what its digest says/);
});
check('Download folder is offered only by a server whose handshake lists view=blob', () => {
  assert.equal(view.servesBlobs(['events', 'blob', 'blobs']), true);
  assert.equal(view.servesBlobs(['events']), false);
  assert.equal(view.servesBlobs(null), false);
});

console.log('snapshot view');
console.log(results.join('\n'));
