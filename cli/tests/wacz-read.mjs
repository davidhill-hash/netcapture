// Reads a WACZ back for the tests, on its own: its ZIP from the central
// directory (zip64 included), each entry's CRC checked, and its WARC
// records parsed from each index line's offset and length. Shares nothing
// with cli/wacz.mjs, so that a mistake there is not read back as it was
// written. Used by cli/tests/wacz.test.mjs, wacz-command.test.mjs and the
// browser tests' wacz scenario. Each function returns what it found and
// throws on what a reader would refuse.

import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const U32 = 0xffffffff;

/** The CRC-32 of `bytes`, bit by bit: slow, and independent of the writer's table. */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** The fields of a zip64 extended information extra field in `extra`, or null. */
function zip64Of(extra) {
  for (let i = 0; i + 4 <= extra.length; ) {
    const id = extra.readUInt16LE(i);
    const size = extra.readUInt16LE(i + 2);
    if (id === 0x0001) return extra.subarray(i + 4, i + 4 + size);
    i += 4 + size;
  }
  return null;
}

/**
 * The entries of the ZIP in `bytes`, by name: { name, method, flags, crc,
 * size, offset, dataStart, data, zip64, local }, each one's data checked
 * against its CRC and its local header against the central directory. The
 * zip64 end record is used when the end record says so.
 */
export function readZip(bytes) {
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('no end of central directory');
  let count = bytes.readUInt16LE(end + 10);
  let cdSize = bytes.readUInt32LE(end + 12);
  let cdOffset = bytes.readUInt32LE(end + 16);
  let zip64End = false;
  if (end >= 20 && bytes.readUInt32LE(end - 20) === 0x07064b50) {
    const at = Number(bytes.readBigUInt64LE(end - 20 + 8));
    if (bytes.readUInt32LE(at) !== 0x06064b50) throw new Error('the zip64 locator points at no zip64 end record');
    count = Number(bytes.readBigUInt64LE(at + 32));
    cdSize = Number(bytes.readBigUInt64LE(at + 40));
    cdOffset = Number(bytes.readBigUInt64LE(at + 48));
    zip64End = true;
  }
  const entries = new Map();
  let p = cdOffset;
  for (let k = 0; k < count; k++) {
    if (bytes.readUInt32LE(p) !== 0x02014b50) throw new Error(`no central directory header at ${p}`);
    const flags = bytes.readUInt16LE(p + 8);
    const method = bytes.readUInt16LE(p + 10);
    const crc = bytes.readUInt32LE(p + 16);
    let compressed = bytes.readUInt32LE(p + 20);
    let size = bytes.readUInt32LE(p + 24);
    const nameLength = bytes.readUInt16LE(p + 28);
    const extraLength = bytes.readUInt16LE(p + 30);
    const commentLength = bytes.readUInt16LE(p + 32);
    let offset = bytes.readUInt32LE(p + 42);
    const name = bytes.subarray(p + 46, p + 46 + nameLength).toString('utf8');
    const extra = bytes.subarray(p + 46 + nameLength, p + 46 + nameLength + extraLength);
    const z = zip64Of(extra);
    let zi = 0;
    if (size === U32) (size = Number(z.readBigUInt64LE(zi)), (zi += 8));
    if (compressed === U32) (compressed = Number(z.readBigUInt64LE(zi)), (zi += 8));
    if (offset === U32) (offset = Number(z.readBigUInt64LE(zi)), (zi += 8));
    if (compressed !== size) throw new Error(`${name} is not stored: ${compressed} bytes for ${size}`);
    if (bytes.readUInt32LE(offset) !== 0x04034b50) throw new Error(`${name}: no local header at ${offset}`);
    const localNameLength = bytes.readUInt16LE(offset + 26);
    const localExtraLength = bytes.readUInt16LE(offset + 28);
    const localName = bytes.subarray(offset + 30, offset + 30 + localNameLength).toString('utf8');
    if (localName !== name) throw new Error(`${name}: its local header names ${localName}`);
    const localExtra = bytes.subarray(offset + 30 + localNameLength, offset + 30 + localNameLength + localExtraLength);
    const localFlags = bytes.readUInt16LE(offset + 6);
    const localMethod = bytes.readUInt16LE(offset + 8);
    const localCrc = bytes.readUInt32LE(offset + 14);
    let localSize = bytes.readUInt32LE(offset + 22);
    const localZip64 = zip64Of(localExtra);
    if (localSize === U32 && localZip64) localSize = Number(localZip64.readBigUInt64LE(0));
    if (localFlags !== flags || localMethod !== method) throw new Error(`${name}: its local header's flags or method differ`);
    const dataStart = offset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(dataStart, dataStart + size);
    if (crc32(data) !== crc) throw new Error(`${name}: CRC-32 ${crc32(data).toString(16)}, the directory says ${crc.toString(16)}`);
    if (flags & 0x0008) {
      const d = dataStart + size;
      if (bytes.readUInt32LE(d) !== 0x08074b50 || bytes.readUInt32LE(d + 4) !== crc) throw new Error(`${name}: no data descriptor with its CRC`);
      const described = localZip64 ? Number(bytes.readBigUInt64LE(d + 16)) : bytes.readUInt32LE(d + 12);
      if (described !== size) throw new Error(`${name}: its data descriptor says ${described} bytes`);
    } else if (localCrc !== crc || localSize !== size) {
      throw new Error(`${name}: its local header says CRC ${localCrc.toString(16)} and ${localSize} bytes`);
    }
    entries.set(name, { name, method, flags, crc, size, offset, dataStart, data, zip64: !!z || !!localZip64, local: { zip64: !!localZip64 } });
    p += 46 + nameLength + extraLength + commentLength;
  }
  if (p !== cdOffset + cdSize) throw new Error('the central directory is not the size its end record says');
  return { entries, zip64End, count };
}

/** One WARC record from `bytes`: { version, headers (Map, lower-case names), block, rest }, `rest` what follows its end. */
export function parseRecord(bytes) {
  const headEnd = bytes.indexOf('\r\n\r\n');
  if (headEnd < 0) throw new Error('a record with no end to its header');
  const lines = bytes.subarray(0, headEnd).toString('utf8').split('\r\n');
  const version = lines.shift();
  if (version !== 'WARC/1.1') throw new Error(`not a WARC/1.1 record: ${version}`);
  const headers = new Map();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon < 1) throw new Error(`a header line with no name: ${line}`);
    const name = line.slice(0, colon).toLowerCase();
    if (headers.has(name)) throw new Error(`${name} twice`);
    headers.set(name, line.slice(colon + 1).trim());
  }
  const length = Number(headers.get('content-length'));
  if (!Number.isSafeInteger(length)) throw new Error('no Content-Length');
  const start = headEnd + 4;
  const block = bytes.subarray(start, start + length);
  if (block.length !== length) throw new Error('a record shorter than its Content-Length');
  if (bytes.subarray(start + length, start + length + 4).toString('latin1') !== '\r\n\r\n') throw new Error('a record that does not end with two CRLFs');
  return { version, headers, block, rest: bytes.subarray(start + length + 4) };
}

/** An HTTP message in a record's block: { line, headers ([name, value]), body }. */
export function parseHttp(block) {
  const end = block.indexOf('\r\n\r\n');
  if (end < 0) throw new Error('an HTTP message with no end to its head');
  const [line, ...rest] = block.subarray(0, end).toString('latin1').split('\r\n');
  const headers = rest.map((l) => {
    const colon = l.indexOf(':');
    if (colon < 1) throw new Error(`an HTTP header line with no name: ${l}`);
    return [l.slice(0, colon), l.slice(colon + 1).trim()];
  });
  return { line, headers, body: block.subarray(end + 4) };
}

const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** Whether a record's digests are those of its block and payload (the payload being the HTTP message's body for a request or a response, and the block itself for a resource). */
export function digestsHold(record) {
  const payload = record.headers.get('warc-type') === 'resource' ? record.block : parseHttp(record.block).body;
  return record.headers.get('warc-block-digest') === sha256(record.block) && record.headers.get('warc-payload-digest') === sha256(payload);
}

/**
 * A WACZ's contents: { zip, files (name -> Buffer), datapackage, warc (the
 * stored archive), records ([record], every one of the WARC, in order,
 * each with its `offset` and `length` there), index (the CDXJ lines,
 * whichever form the index has), pages (the lines of pages.jsonl) }.
 * Every gzip member of the WARC must hold exactly one record.
 */
export function readWacz(bytes) {
  const zip = readZip(bytes);
  const files = new Map([...zip.entries].map(([name, e]) => [name, e.data]));
  const json = (name) => JSON.parse(files.get(name).toString('utf8'));
  const warc = files.get('archive/data.warc.gz');
  const records = [];
  // Each member on its own: gunzip reads concatenated members whole, so
  // members are found by their header and each must hold one record.
  for (let at = 0; at < warc.length; ) {
    let length = 0;
    for (let next = at + 18; next <= warc.length; next++) {
      if (next === warc.length || (warc[next] === 0x1f && warc[next + 1] === 0x8b && warc[next + 2] === 8)) {
        try {
          const record = parseRecord(gunzipSync(warc.subarray(at, next)));
          if (record.rest.length) continue;
          records.push({ ...record, offset: at, length: next - at });
          length = next - at;
          break;
        } catch {
          continue;
        }
      }
    }
    if (!length) throw new Error(`no gzip member holding one record at ${at}`);
    at += length;
  }
  let index;
  if (files.has('indexes/index.cdx')) index = files.get('indexes/index.cdx').toString('utf8').split('\n').filter(Boolean);
  else index = gunzipSync(files.get('indexes/index.cdx.gz')).toString('utf8').split('\n').filter(Boolean);
  const pages = files.get('pages/pages.jsonl').toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { zip, files, datapackage: json('datapackage.json'), digest: json('datapackage-digest.json'), warc, records, index, pages };
}

/**
 * Everything a WACZ holds, as one Buffer to search: its WARC and index
 * decompressed, and every other file as it is.
 */
export function plainOf(wacz) {
  const parts = [gunzipSync(wacz.warc), Buffer.from(wacz.index.join('\n'))];
  for (const [name, bytes] of wacz.files) if (name !== 'archive/data.warc.gz' && name !== 'indexes/index.cdx.gz') parts.push(bytes);
  return Buffer.concat(parts);
}

/** A CDXJ line: { urlkey, timestamp, json }. */
export function parseCdx(line) {
  const space = line.indexOf(' ');
  const second = line.indexOf(' ', space + 1);
  return { urlkey: line.slice(0, space), timestamp: line.slice(space + 1, second), json: JSON.parse(line.slice(second + 1)) };
}

/** The record an index line's offset and length name, gunzipped on its own. */
export function recordAt(warc, cdx) {
  const offset = Number(cdx.json.offset);
  const length = Number(cdx.json.length);
  return parseRecord(gunzipSync(warc.subarray(offset, offset + length)));
}
