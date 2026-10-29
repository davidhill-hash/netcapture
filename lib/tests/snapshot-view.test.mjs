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
