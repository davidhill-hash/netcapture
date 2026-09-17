// Builds the extension archive served at /netcapture-extension.zip.
//
// The archive is produced on request rather than at build time so that the
// copy of baked.js inside it can carry the address the server is actually
// reachable at. That address is not known when a container image is built.

import 'server-only';

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { deflateRawSync } from 'node:zlib';

const SOURCE = join(process.cwd(), 'extension');

/** Development files that are not part of the installed extension. */
const SKIP = new Set(['tests', 'package.json', 'node_modules', '.DS_Store']);

const BAKED_FILE = 'baked.js';
const BAKED_BLANK = "export const BAKED_SERVER_BASE = '';";

export interface ExtensionArchive {
  data: Buffer;
  version: string;
  files: number;
}

interface SourceFile {
  name: string;
  data: Buffer;
}

async function walk(dir: string, base = dir): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  for (const name of (await readdir(dir)).sort()) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if ((await stat(full)).isDirectory()) out.push(...(await walk(full, base)));
    else out.push({ name: relative(base, full).split(sep).join('/'), data: await readFile(full) });
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// A fixed timestamp keeps the archive byte-identical for identical input.
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

/** Minimal ZIP writer (deflate, no ZIP64). Avoids a dependency for ~60 lines. */
function zip(files: SourceFile[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const compressed = deflateRawSync(file.data, { level: 9 });
    const crc = crc32(file.data);

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(8, 8); // method: deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    name.copy(local, 30);
    locals.push(local, compressed);

    const entry = Buffer.alloc(46 + name.length);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4); // version made by
    entry.writeUInt16LE(20, 6); // version needed
    entry.writeUInt16LE(0, 8); // flags
    entry.writeUInt16LE(8, 10); // method: deflate
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(file.data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    // extra, comment, disk, internal attrs (2 bytes each) and external attrs (4)
    // stay zero.
    entry.writeUInt32LE(offset, 42);
    name.copy(entry, 46);
    central.push(entry);

    offset += local.length + compressed.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, directory, end]);
}

/**
 * Normalises a server address to `scheme://host[/path]` with no trailing
 * slash. Returns '' for anything that is not an http(s) URL.
 */
export function normaliseBase(raw: string | null | undefined): string {
  if (!raw) return '';
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/**
 * The address a downloaded extension should be configured with.
 *
 * NETCAPTURE_PUBLIC_URL wins when set. Otherwise the address is taken from the
 * request, honouring the forwarding headers a reverse proxy sets.
 */
export function publicBase(headers: Headers): string {
  const configured = normaliseBase(process.env.NETCAPTURE_PUBLIC_URL);
  if (configured) return configured;
  const host = headers.get('x-forwarded-host') ?? headers.get('host');
  if (!host) return '';
  const forwarded = headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  return normaliseBase(`${forwarded ?? (local ? 'http' : 'https')}://${host}`);
}

const cache = new Map<string, ExtensionArchive>();

/** Builds (or returns the cached) archive configured for `serverBase`. */
export async function extensionArchive(serverBase: string): Promise<ExtensionArchive> {
  // The source is fixed for the life of a production process. In development
  // it changes, so the cache is skipped.
  const cached = process.env.NODE_ENV === 'production' ? cache.get(serverBase) : undefined;
  if (cached) return cached;

  const files = await walk(SOURCE);
  const manifest = files.find((f) => f.name === 'manifest.json');
  const baked = files.find((f) => f.name === BAKED_FILE);
  if (!manifest) throw new Error('extension/manifest.json is missing');
  if (!baked || !baked.data.toString('utf8').includes(BAKED_BLANK)) {
    throw new Error(`extension/${BAKED_FILE} must contain: ${BAKED_BLANK}`);
  }
  if (serverBase) {
    baked.data = Buffer.from(
      baked.data
        .toString('utf8')
        .replace(BAKED_BLANK, `export const BAKED_SERVER_BASE = ${JSON.stringify(serverBase)};`),
    );
  }

  const archive: ExtensionArchive = {
    data: zip(files),
    version: String((JSON.parse(manifest.data.toString('utf8')) as { version?: string }).version ?? ''),
    files: files.length,
  };
  cache.set(serverBase, archive);
  return archive;
}
