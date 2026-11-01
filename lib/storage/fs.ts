// CaptureStore backed by a directory on disk, selected by NETCAPTURE_DIR. The
// layout matches the blob backend, since the layout belongs to the protocol:
//
//   <root>/captures/<project>/<id>/meta.json
//   <root>/captures/<project>/<id>/chunks/000001.json
//   <root>/captures/<project>/<id>/pages/000001.json
//   <root>/captures/<project>/<id>/events/000001.json
//   <root>/captures/<project>/<id>/refs/000001/<hex>.json  the blobs a chunk sent
//                                                       as seq 1 references, one
//                                                       file for each set sent
//   <root>/blobs/<project>/sha256/<hh>/<hex>          the blobs feature
//   <root>/blobs/<project>/tmp/<random>.tmp           a blob being written
//
// With this backend a capture never leaves the machine that recorded it.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

import {
  BLOB_ROOT,
  EMPTY_DIGEST,
  blobAtRest,
  blobKey,
  blobOfKey,
  captureKey,
  chunkRows,
  dedupePages,
  eventRows,
  isName,
  isRefsKey,
  isStorageKey,
  jsonAtRest,
  pad,
  pageOf,
  projectKey,
  refsList,
  refsObject,
  ROOT,
  storedArray,
  storedText,
  summariseProjects,
  unpacked,
} from './shared';
import type { BlobTotals, CaptureMeta, CaptureStore, HarEntry, ProjectSummary, StoredObject } from './types';

/**
 * Flushes a directory's entries to disk, a rename into it among them. A
 * platform that cannot open a directory, as Windows cannot, or flush one, is
 * left to its own guarantees; any other failure throws.
 */
async function syncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return;
  }
  try {
    await handle.sync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR', 'EBADF'].includes(code ?? '')) throw err;
  } finally {
    await handle.close();
  }
}

/**
 * Writes `data` to `tmp`, flushes it to disk, renames it to `path`, and
 * flushes the directory of `path`. Rename is atomic within a filesystem, so
 * no reader finds `path` half written; the flushes make it durable, so that
 * after a crash or a power cut `path` holds all of `data` or what it held
 * before. Without them, a filesystem that writes data later than it renames,
 * as ext4 with delayed allocation does for a new name, and XFS, can be left
 * with the name and no bytes: a blob that dedupe then keeps for good, or a
 * refs file that lists nothing a sweep should keep.
 */
async function writeDurably(tmp: string, data: string | Uint8Array, path: string): Promise<void> {
  try {
    const handle = await open(tmp, 'w');
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  await syncDirectory(dirname(path));
}

/**
 * How old a file under a project's blobs/<project>/tmp/ must be to be what a
 * write that never finished left, as one the process was killed during: a
 * write in progress is seconds old.
 */
const LEFTOVER_MS = 60 * 60 * 1000;

export function createFsStore(rootDir: string): CaptureStore {
  const base = resolve(rootDir);
  const root = join(base, ROOT);
  const blobRoot = join(base, BLOB_ROOT);

  /**
   * Whether `path` resolves to the capture root or below it. Every path this
   * backend reads, lists, writes or removes is checked with it, behind the
   * names checked by safeName() and by captureKey(): this backend turns names
   * into real filesystem paths, so a path that resolves outside captures/ is
   * refused rather than used.
   */
  const within = (path: string) => {
    const full = resolve(path);
    return full === root || full.startsWith(root + sep);
  };

  /** The absolute path of a storage key. Throws for one that resolves outside captures/. */
  const pathOf = (key: string) => {
    const path = join(base, ...key.split('/'));
    if (!within(path)) throw new Error(`storage key outside ${ROOT}/: ${JSON.stringify(key)}`);
    return path;
  };

  /**
   * The absolute path of a blob, or of a blob being written, in `project`.
   * Held to that project's directory below blobs/, as pathOf() holds a
   * capture's to captures/, behind the checks blobKey() makes of the names:
   * blobs are a root of their own, and a path that resolved from there into
   * captures/, or out of the data directory, is refused rather than used.
   */
  const blobPathOf = (project: string, ...path: string[]) => {
    const own = join(blobRoot, project);
    const full = resolve(own, ...path);
    if (!isName(project) || dirname(own) !== blobRoot || !full.startsWith(own + sep)) {
      throw new Error(`blob path outside ${BLOB_ROOT}/${project}/: ${JSON.stringify(path.join('/'))}`);
    }
    return full;
  };
  const blobPath = (project: string, digest: string) => blobPathOf(project, ...blobKey(project, digest).split('/').slice(2));

  /** The projects whose leftovers under tmp/ this store has removed. */
  const tidied = new Set<string>();

  /**
   * Removes what writes that never finished left under a project's tmp/: its
   * files older than LEFTOVER_MS. Once per project for the life of the
   * store, at its first blob write there, which a process killed and started
   * again makes before long. Nothing else would ever remove them.
   */
  async function removeLeftovers(project: string): Promise<void> {
    if (tidied.has(project)) return;
    tidied.add(project);
    let names: string[];
    try {
      names = await readdir(blobPathOf(project, 'tmp'));
    } catch {
      return; // no tmp/ yet
    }
    const before = Date.now() - LEFTOVER_MS;
    for (const name of names) {
      const path = blobPathOf(project, 'tmp', name);
      const info = await stat(path).catch(() => null);
      if (info?.isFile() && info.mtimeMs < before) await rm(path, { force: true });
    }
  }

  const dir = (project: string, id: string) => pathOf(captureKey(project, id));
  const metaPath = (project: string, id: string) => pathOf(captureKey(project, id, 'meta.json'));
  const chunkPath = (project: string, id: string, seq: number) =>
    pathOf(captureKey(project, id, 'chunks', `${pad(seq)}.json`));
  const pagePath = (project: string, id: string, seq: number) =>
    pathOf(captureKey(project, id, 'pages', `${pad(seq)}.json`));
  const eventsPath = (project: string, id: string, seq: number) =>
    pathOf(captureKey(project, id, 'events', `${pad(seq)}.json`));

  async function readJson<T>(path: string): Promise<T | null> {
    if (!within(path)) return null;
    try {
      return JSON.parse(await storedText(await readFile(path))) as T;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') console.warn('[store] read failed:', path, String(err));
      return null;
    }
  }

  async function writeJson(path: string, value: unknown, compress = false): Promise<void> {
    const data = await jsonAtRest(value, compress);
    await mkdir(dirname(path), { recursive: true });
    // Written to a temp file and renamed into place, durably (writeDurably),
    // so a reader polling a live capture never sees a partial file, nor does
    // one after a crash. The temp name is unique to this write: a resent
    // chunk can race the original whose acknowledgement was lost, and with a
    // shared name both would write into one file and publish it
    // half-written. With a name per write, each renames a complete file and
    // the last one wins.
    await writeDurably(`${path}.${randomUUID()}.tmp`, data, path);
  }

  /**
   * Every file under a prefix, as (pathname, size), pathname relative to base.
   * Only files at a storage key (isStorageKey), as the blob backend lists: 1.0.0
   * stored a capture under a project such as "..." as a directory like any
   * other, and listed it would show as a project that no route accepts, so
   * that nothing could open, filter or delete it.
   */
  async function listUnder(absPrefix: string): Promise<{ pathname: string; size: number }[]> {
    if (!within(absPrefix)) return [];
    const found: { pathname: string; size: number }[] = [];
    const walk = async (path: string) => {
      let items;
      try {
        items = await readdir(path, { withFileTypes: true });
      } catch {
        return; // a project or capture that does not exist lists as empty
      }
      for (const item of items) {
        const child = join(path, item.name);
        if (item.isDirectory()) {
          await walk(child);
        } else if (!item.name.endsWith('.tmp')) {
          // Slash-separated and rooted at "captures/", so the shared helpers
          // split it the same way they split a blob pathname.
          const pathname = child.slice(base.length + 1).split(sep).join('/');
          if (!isStorageKey(pathname)) continue;
          const info = await stat(child).catch(() => null);
          if (info) found.push({ pathname, size: info.size });
        }
      }
    };
    await walk(absPrefix);
    return found.sort((a, b) => a.pathname.localeCompare(b.pathname));
  }

  /** A file's text, gzipped or not, or null when there is no such file. Any other failure throws. */
  async function readText(path: string): Promise<string | null> {
    if (!within(path)) return null;
    try {
      return await storedText(await readFile(path));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  /**
   * The path of a key a caller passes back (see chunkKeys), or null for one
   * captureKey() could not have built, which leads outside captures/ or, through
   * a "." or ".." segment, to another capture than it names.
   */
  const keyPath = (key: string) => (isStorageKey(key) ? pathOf(key) : null);

  /**
   * Every file under `dir`, a project's captures or its blobs, as the
   * report and the sweep list them (projectObjects): with the temporary
   * files of writes in progress, which listUnder() leaves out, `pending`
   * while they are younger than LEFTOVER_MS, and a version that any write
   * of a file changes, a rename into place, which gives the name a new
   * inode, among them. A directory that is not there lists as empty; any
   * other failure throws, where listUnder() passes over it: a refs file
   * left out of a sweep's listing would free what it lists.
   */
  async function objectsUnder(dir: string): Promise<StoredObject[]> {
    const found: StoredObject[] = [];
    const missing = (err: unknown) => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');
    const walk = async (path: string) => {
      let items;
      try {
        items = await readdir(path, { withFileTypes: true });
      } catch (err) {
        if (missing(err)) return;
        throw err;
      }
      for (const item of items) {
        const child = join(path, item.name);
        if (item.isDirectory()) {
          await walk(child);
          continue;
        }
        // Gone since the directory was read: a write that renamed it, or
        // a capture being deleted, which the next listing shows.
        const info = await stat(child, { bigint: true }).catch((err) => {
          if (missing(err)) return null;
          throw err;
        });
        if (!info) continue;
        found.push({
          key: relative(base, child).split(sep).join('/'),
          size: Number(info.size),
          written: Number(info.mtimeMs),
          version: `${info.size}:${info.mtimeNs}:${info.ino}`,
          pending: item.name.endsWith('.tmp') && Number(info.mtimeMs) > Date.now() - LEFTOVER_MS,
        });
      }
    };
    await walk(dir);
    return found;
  }

  /** The directory of a project's blobs, held to blobs/ as blobPathOf() holds what is in it. */
  const blobsDir = (project: string) => {
    const own = join(blobRoot, project);
    if (!isName(project) || dirname(own) !== blobRoot) throw new Error(`blob directory outside ${BLOB_ROOT}/: ${JSON.stringify(project)}`);
    return own;
  };

  /**
   * Removes the directories of a project's blobs that removing `digests`
   * left empty: their shards, then sha256/, tmp/ and the project's own, each
   * only when it is empty, so that a project swept of every blob, as a
   * conformance run's project of its own is, leaves no directory behind. An
   * upload that finds a directory gone while it makes it or writes in it
   * makes it again (writeBlob()). One that cannot be removed for another
   * reason is left, with a warning: its blobs are removed by then.
   */
  async function removeEmptied(project: string, digests: string[]) {
    const own = blobsDir(project);
    const shards = [...new Set(digests.map((digest) => dirname(blobPath(project, digest))))];
    for (const dir of [...shards, join(own, 'sha256'), join(own, 'tmp'), own]) {
      try {
        await rmdir(dir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code)) console.warn('[store] could not remove an empty blob directory:', dir, String(err));
      }
    }
  }

  return {
    name: `filesystem (${base})`,

    async startCapture(meta) {
      const doc: CaptureMeta = { ...meta, status: 'recording' };
      await writeJson(metaPath(meta.project, meta.id), doc);
      return doc;
    },

    async writeChunk(project, id, seq, entries, pages, options) {
      await writeJson(chunkPath(project, id, seq), entries, Boolean(options?.compress));
      if (pages?.length) await writeJson(pagePath(project, id, seq), pages);
    },

    async writeEvents(project, id, seq, events, options) {
      const path = eventsPath(project, id, seq);
      if (events.length) await writeJson(path, events, Boolean(options?.compress));
      else await rm(path, { force: true });
    },

    async writeRefs(project, id, seq, digests) {
      if (!digests.length) return;
      const refs = refsObject(project, id, seq, digests);
      // Whole and flushed, as every file (writeJson): one found empty would
      // list nothing a sweep must keep.
      await writeJson(pathOf(refs.key), refs.digests);
    },

    async finishCapture(project, id, patch) {
      const current = await readJson<CaptureMeta>(metaPath(project, id));
      if (!current) return null;
      const next: CaptureMeta = { ...current, ...patch, status: 'finished' };
      await writeJson(metaPath(project, id), next);
      return next;
    },

    async missingBlobs(project, digests) {
      const present = await Promise.all(
        digests.map((digest) =>
          stat(blobPath(project, digest)).then(
            // A file of no bytes is a blob only at the empty blob's address:
            // any other blob has bytes, and so has the gzip of any. One with
            // none was left by a crash on a filesystem that did not keep the
            // flush writeBlob makes, and is missing until uploaded again.
            (info) => info.isFile() && (info.size > 0 || digest === EMPTY_DIGEST),
            (err) => {
              // Not there, or a shard directory not made yet. Anything else,
              // such as a permission error, is not an answer.
              const code = (err as NodeJS.ErrnoException).code;
              if (code === 'ENOENT' || code === 'ENOTDIR') return false;
              throw err;
            },
          ),
        ),
      );
      return digests.filter((_, i) => !present[i]);
    },

    async writeBlob(project, digest, bytes, options) {
      const path = blobPath(project, digest);
      const data = await blobAtRest(bytes, Boolean(options?.compress));
      await removeLeftovers(project).catch((err) => console.warn('[store] could not remove what writes left under tmp/:', project, String(err)));
      // Written whole under a name of its own, beside the shards, and renamed
      // to its address, durably (writeDurably): missingBlobs never finds a
      // blob half written, after a crash either, and two uploads of one
      // digest each rename a whole file, the last one winning with the same
      // bytes. Named .tmp, as every temporary file is, which every walk of
      // the tree skips.
      const tmp = blobPathOf(project, 'tmp', `${randomUUID()}.tmp`);
      // A sweep removes the directories it leaves empty (removeBlobs()),
      // which can be while this makes them or writes in them: mkdir() itself
      // then fails, with ENOENT, or on macOS ENOTDIR, as the open or the
      // rename does, and the directories are made and the write made again.
      for (let attempt = 1; ; attempt++) {
        try {
          await mkdir(dirname(path), { recursive: true });
          await mkdir(dirname(tmp), { recursive: true });
          await writeDurably(tmp, data, path);
          return;
        } catch (err) {
          if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '') || attempt === 3) throw err;
        }
      }
    },

    async readBlob(project, digest) {
      const path = blobPath(project, digest);
      let handle;
      try {
        handle = await open(path, 'r');
      } catch (err) {
        // Not there, or a shard directory not made yet. Anything else is not an answer.
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null;
        throw err;
      }
      let info;
      try {
        info = await handle.stat();
      } catch (err) {
        await handle.close();
        throw err;
      }
      // A file of no bytes is a blob only at the empty blob's address, as missingBlobs reads it.
      if (!info.isFile() || (info.size === 0 && digest !== EMPTY_DIGEST)) {
        await handle.close();
        return null;
      }
      // The stream closes the file once it has been read, or destroyed.
      return unpacked(handle.createReadStream());
    },

    // The blobs first and the captures last: a refs file written while the
    // blobs are walked is then in the listing (lib/sweep.ts).
    async projectObjects(project) {
      return [...(await objectsUnder(blobsDir(project))), ...(await objectsUnder(pathOf(projectKey(project))))];
    },

    async readRefs(key) {
      if (!isRefsKey(key)) throw new Error(`not a refs object: ${JSON.stringify(key)}`);
      const text = await readText(pathOf(key));
      return text === null ? null : refsList(text, key);
    },

    async blobTotals(): Promise<BlobTotals[]> {
      let projects;
      try {
        projects = await readdir(blobRoot, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
      }
      const rows: BlobTotals[] = [];
      for (const item of projects) {
        if (!item.isDirectory() || !isName(item.name)) continue;
        let blobs = 0;
        let bytes = 0;
        for (const object of await objectsUnder(join(blobsDir(item.name), 'sha256'))) {
          if (blobOfKey(object.key)?.project !== item.name) continue;
          blobs += 1;
          bytes += object.size;
        }
        if (blobs) rows.push({ project: item.name, blobs, bytes });
      }
      return rows.sort((a, b) => (a.project < b.project ? -1 : a.project > b.project ? 1 : 0));
    },

    async removeBlobs(project, digests) {
      const removed: string[] = [];
      const remove = async (digest: string) => {
        try {
          await rm(blobPath(project, digest));
          removed.push(digest);
        } catch (err) {
          // Removed already, by another sweep.
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      };
      for (let i = 0; i < digests.length; i += 16) await Promise.all(digests.slice(i, i + 16).map(remove));
      await removeEmptied(project, digests);
      return removed;
    },

    async listCaptures(project, limit, before) {
      const all = await listUnder(project ? pathOf(projectKey(project)) : root);
      const bytesByDir = new Map<string, number>();
      const metaPaths: string[] = [];
      for (const file of all) {
        const parts = file.pathname.split('/');
        if (parts.length < 4) continue;
        const key = parts.slice(0, 3).join('/');
        bytesByDir.set(key, (bytesByDir.get(key) ?? 0) + file.size);
        if (file.pathname.endsWith('/meta.json')) metaPaths.push(file.pathname);
      }
      const metas = await Promise.all(
        pageOf(metaPaths, limit, before).map((p) => readJson<CaptureMeta>(pathOf(p))),
      );
      return metas
        .filter((m): m is CaptureMeta => Boolean(m))
        .map((m) => ({ ...m, bytes: bytesByDir.get(`${ROOT}/${m.project}/${m.id}`) ?? 0 }));
    },

    async listProjects(): Promise<ProjectSummary[]> {
      return summariseProjects(await listUnder(root));
    },

    async readMeta(project, id) {
      return readJson<CaptureMeta>(metaPath(project, id));
    },

    async readPages(project, id) {
      const files = await listUnder(pathOf(captureKey(project, id, 'pages')));
      const all: Record<string, unknown>[] = [];
      for (const file of files) {
        all.push(...(storedArray(await readText(pathOf(file.pathname)), file.pathname) as Record<string, unknown>[]));
      }
      return dedupePages(all);
    },

    async chunkKeys(project, id) {
      return (await listUnder(pathOf(captureKey(project, id, 'chunks')))).map((f) => f.pathname);
    },

    async readChunk(key) {
      const path = keyPath(key);
      return path ? (storedArray(await readText(path), key) as HarEntry[]) : [];
    },

    async readChunkText(key) {
      const path = keyPath(key);
      return path ? readText(path) : null;
    },

    async eventKeys(project, id) {
      return eventRows(await listUnder(pathOf(captureKey(project, id, 'events'))));
    },

    async readEvents(key) {
      const path = keyPath(key);
      return path ? storedArray(await readText(path), key) : [];
    },

    async readEventsText(key) {
      const path = keyPath(key);
      return path ? readText(path) : null;
    },

    async readSeqEvents(project, id, seq) {
      // Routes refuse any other seq; no key is built from one.
      if (!Number.isSafeInteger(seq) || seq < 1) return null;
      const path = eventsPath(project, id, seq);
      const text = await readText(path);
      return text === null ? null : storedArray(text, path);
    },

    async listChunks(project, id) {
      return chunkRows(await listUnder(dir(project, id)));
    },

    async readStoredChunk(project, id, seq) {
      // Routes refuse any other seq; no key is built from one.
      if (!Number.isSafeInteger(seq) || seq < 1) return null;
      const entries = await readText(chunkPath(project, id, seq));
      if (entries === null) return null;
      return {
        entries,
        pages: await readText(pagePath(project, id, seq)),
        events: await readText(eventsPath(project, id, seq)),
      };
    },

    async deleteCapture(project, id) {
      const target = dir(project, id);
      // Recursive, so held to exactly one capture's directory, two levels
      // below the root, whatever the names resolved to.
      if (dirname(dirname(resolve(target))) !== root) return 0;
      const files = await listUnder(target);
      if (!files.length) return 0;
      await rm(target, { recursive: true, force: true });
      // A project exists exactly as long as it has captures, so an empty
      // directory would list as a phantom project. rmdir rather than rm: it
      // refuses a directory that still holds another capture.
      await rmdir(dirname(target)).catch(() => {});
      return files.length;
    },
  };
}
