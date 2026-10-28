// The reports' local cache: the digests of each capture's chunks
// (digest.mjs), so that a project read again reads only what is new
// (docs/export.md, The cache).
//
//   $XDG_CACHE_HOME/netcapture/<server>/<project>/captures/<capture>/chunks/000004.json
//   $XDG_CACHE_HOME/netcapture/<server>/<project>/captures/<capture>/capture.json
//   $XDG_CACHE_HOME/netcapture/<server>/<project>/project.json
//
// XDG_CACHE_HOME defaults to ~/.cache. <server> is the first 12 hex digits
// of the SHA-256 of the server's address; the secret is never part of a
// path. A capture's chunk digests are kept a file a seq while it may still
// change, and collapsed into capture.json once it is finished.
// project.json holds what the last run templated, for the notes of what
// changed. Captures have a directory of their own, as a capture may be
// called project.json. Directories are 0700 and files 0600: a digest holds masked
// facts, but they are facts of captures, which are credentials. Every file
// is written whole and renamed into place, so two runs at once never read
// half of one.

import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** A project or capture name as the protocol allows one, never made only of dots: safe as a directory's name. */
const NAME = /^[A-Za-z0-9._-]{1,120}$/;
export const isName = (name) => typeof name === 'string' && NAME.test(name) && !/^\.+$/.test(name);
const safe = isName;
const pad = (seq) => String(seq).padStart(6, '0');

/** Where the cache lives: $XDG_CACHE_HOME/netcapture, else ~/.cache/netcapture. */
export function cacheRoot(env = process.env) {
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'netcapture');
}

/** The directory of one server's cache under `root`, by a hash of its address. */
export function serverKey(base) {
  return createHash('sha256').update(String(base).replace(/\/+$/, '')).digest('hex').slice(0, 12);
}

async function writeAtomic(file, dir, value) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The size of what is under `dir`, in bytes, and how many capture directories it holds. */
async function sizeOf(dir) {
  let bytes = 0;
  try {
    for (const item of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (item.isFile()) bytes += (await stat(join(item.parentPath, item.name))).size;
    }
  } catch {
    /* nothing there */
  }
  return bytes;
}

/** The capture directories of a project directory. */
async function capturesIn(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory() && safe(d.name)).map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * The cache of the server at `base`, under `root` (cacheRoot()). Names that
 * are not valid protocol names are never used as paths: reads of them give
 * nothing, and writes are skipped.
 */
export function openCache({ root = cacheRoot(), base }) {
  const dir = join(root, serverKey(base));
  const capturesDir = (project) => join(dir, project, 'captures');
  const captureDir = (project, id) => join(capturesDir(project), id);
  const ok = (...names) => names.every(safe);

  return {
    root,
    dir,
    async readCapture(project, id) {
      return ok(project, id) ? readJson(join(captureDir(project, id), 'capture.json')) : null;
    },
    async writeCapture(project, id, value) {
      if (!ok(project, id)) return;
      const at = captureDir(project, id);
      await writeAtomic(join(at, 'capture.json'), at, value);
      await rm(join(at, 'chunks'), { recursive: true, force: true });
    },
    /** The cached chunk digests of a capture not yet collapsed, in seq order. */
    async readChunks(project, id) {
      if (!ok(project, id)) return [];
      const at = join(captureDir(project, id), 'chunks');
      let files = [];
      try {
        files = (await readdir(at)).filter((f) => /^\d{6}\.json$/.test(f)).sort();
      } catch {
        return [];
      }
      const out = [];
      for (const f of files) {
        const chunk = await readJson(join(at, f));
        if (chunk) out.push(chunk);
      }
      return out;
    },
    async writeChunk(project, id, chunk) {
      if (!ok(project, id)) return;
      const at = join(captureDir(project, id), 'chunks');
      await writeAtomic(join(at, `${pad(chunk.seq)}.json`), at, chunk);
    },
    /** Chunk files of seqs a capture no longer has. */
    async removeChunk(project, id, seq) {
      if (ok(project, id)) await rm(join(captureDir(project, id), 'chunks', `${pad(seq)}.json`), { force: true });
    },
    async readProject(project) {
      return ok(project) ? readJson(join(dir, project, 'project.json')) : null;
    },
    async writeProject(project, value) {
      if (ok(project)) await writeAtomic(join(dir, project, 'project.json'), join(dir, project), value);
    },
    async removeCapture(project, id) {
      if (ok(project, id)) await rm(captureDir(project, id), { recursive: true, force: true });
    },
    /** Remove the cached captures of `project` whose ids `keep` does not hold. */
    async prune(project, keep) {
      if (!ok(project)) return;
      for (const id of await capturesIn(capturesDir(project))) if (!keep.has(id)) await rm(captureDir(project, id), { recursive: true, force: true });
    },
    /** What the cache holds for this server: [{ project, captures, bytes }], by project. */
    async stats() {
      let projects = [];
      try {
        projects = (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory() && safe(d.name)).map((d) => d.name).sort();
      } catch {
        return [];
      }
      const out = [];
      for (const project of projects) out.push({ project, captures: (await capturesIn(capturesDir(project))).length, bytes: await sizeOf(join(dir, project)) });
      return out;
    },
    /** Remove what is cached for `project`, or for every project with null: { captures, bytes } removed. */
    async clear(project = null) {
      if (project !== null && !ok(project)) return { captures: 0, bytes: 0 };
      const target = project === null ? dir : join(dir, project);
      const stats = project === null ? await this.stats() : [{ captures: (await capturesIn(capturesDir(project))).length, bytes: await sizeOf(target) }];
      await rm(target, { recursive: true, force: true });
      return stats.reduce((sum, s) => ({ captures: sum.captures + s.captures, bytes: sum.bytes + s.bytes }), { captures: 0, bytes: 0 });
    },
  };
}
