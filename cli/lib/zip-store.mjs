// A ZIP of files stored as they are, made in memory: the web UI's Download
// folder of a snapshot (snapshot-folder.mjs), which a browser cannot write
// as a folder. Pure, and no dependencies: Uint8Arrays in, one Uint8Array
// out. Files are stored, not deflated (method 0), and the ZIP is at most
// 4 GiB, which a snapshot folder never comes near; cli/wacz.mjs has the
// streaming writer, zip64 included, for exports of any size.

const TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The CRC-32 of `bytes`, as ZIP and gzip compute it. */
export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * A ZIP of `files`, [{ path, bytes }], each stored under its path, which is
 * relative, of printable ASCII, and has no `..`. Throws for one that is not,
 * or past 4 GiB.
 */
export function zipFiles(files) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const u16 = (view, at, n) => view.setUint16(at, n, true);
  const u32 = (view, at, n) => view.setUint32(at, n >>> 0, true);
  for (const { path, bytes } of files) {
    if (!/^[\x21-\x7e]+(?:\/[\x21-\x7e]+)*$/.test(path) || path.split('/').includes('..') || path.length > 255) throw new Error(`not a file name for a ZIP: ${path}`);
    const name = encoder.encode(path);
    const crc = crc32(bytes);
    const head = new Uint8Array(30 + name.length);
    const h = new DataView(head.buffer);
    u32(h, 0, 0x04034b50);
    u16(h, 4, 20);
    u16(h, 6, 0x0800);
    u16(h, 8, 0);
    u16(h, 10, 0);
    u16(h, 12, 0x21);
    u32(h, 14, crc);
    u32(h, 18, bytes.length);
    u32(h, 22, bytes.length);
    u16(h, 26, name.length);
    head.set(name, 30);
    chunks.push(head, bytes);
    const entry = new Uint8Array(46 + name.length);
    const c = new DataView(entry.buffer);
    u32(c, 0, 0x02014b50);
    u16(c, 4, (3 << 8) | 20);
    u16(c, 6, 20);
    u16(c, 8, 0x0800);
    u16(c, 10, 0);
    u16(c, 12, 0);
    u16(c, 14, 0x21);
    u32(c, 16, crc);
    u32(c, 20, bytes.length);
    u32(c, 24, bytes.length);
    u16(c, 28, name.length);
    u32(c, 38, (0o100644 << 16) >>> 0);
    u32(c, 42, offset);
    entry.set(name, 46);
    central.push(entry);
    offset += head.length + bytes.length;
    if (offset > 0xffffffff) throw new Error('a ZIP past 4 GiB');
  }
  const size = central.reduce((n, e) => n + e.length, 0);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  u32(e, 0, 0x06054b50);
  u16(e, 8, files.length);
  u16(e, 10, files.length);
  u32(e, 12, size);
  u32(e, 16, offset);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const part of [...chunks, ...central, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
