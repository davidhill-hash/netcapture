// CaptureStore backed by a directory on disk, selected by NETCAPTURE_DIR. The
// layout matches the blob backend, since the layout belongs to the protocol:
//
//   <root>/captures/<project>/<id>/meta.json
//   <root>/captures/<project>/<id>/chunks/000001.json
//   <root>/captures/<project>/<id>/pages/000001.json
//
// With this backend a capture never leaves the machine that recorded it.

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

import { dedupePages, pad, pageOf, ROOT, summariseProjects } from './shared';
import type { CaptureMeta, CaptureStore, HarEntry, ProjectSummary } from './types';

export function createFsStore(rootDir: string): CaptureStore {
  const base = resolve(rootDir);
  const root = join(base, ROOT);

  const dir = (project: string, id: string) => join(root, project, id);
  const metaPath = (project: string, id: string) => join(dir(project, id), 'meta.json');
  const chunkPath = (project: string, id: string, seq: number) =>
    join(dir(project, id), 'chunks', `${pad(seq)}.json`);
  const pagePath = (project: string, id: string, seq: number) =>
    join(dir(project, id), 'pages', `${pad(seq)}.json`);

  /**
   * Second line of defence behind safeName(): this backend turns names into
   * real filesystem paths, so any path that resolves outside the root is
   * refused rather than read.
   */
  const inside = (path: string) => {
    const full = resolve(path);
    return full === base || full.startsWith(base + sep);
  };

  async function readJson<T>(path: string): Promise<T | null> {
    if (!inside(path)) return null;
    try {
      return JSON.parse(await readFile(path, 'utf8')) as T;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') console.warn('[store] read failed:', path, String(err));
      return null;
    }
  }

  async function writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    // Written to a temp file and renamed into place: rename is atomic within a
    // filesystem, so a reader polling a live capture never sees a partial file.
    // The temp name is unique to this write: a resent chunk can race the
    // original whose acknowledgement was lost, and with a shared name both
    // would write into one file and publish it half-written. With a name per
    // write, each renames a complete file and the last one wins.
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(value));
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /** Every file under a prefix, as (pathname, size), pathname relative to base. */
  async function listUnder(absPrefix: string): Promise<{ pathname: string; size: number }[]> {
    if (!inside(absPrefix)) return [];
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
          const info = await stat(child).catch(() => null);
          if (info) {
            // Slash-separated and rooted at "captures/", so the shared helpers
            // split it the same way they split a blob pathname.
            found.push({ pathname: child.slice(base.length + 1).split(sep).join('/'), size: info.size });
          }
        }
      }
    };
    await walk(absPrefix);
    return found.sort((a, b) => a.pathname.localeCompare(b.pathname));
  }

  const abs = (pathname: string) => join(base, ...pathname.split('/'));

  return {
    name: `filesystem (${base})`,

    async startCapture(meta) {
      const doc: CaptureMeta = { ...meta, status: 'recording' };
      await writeJson(metaPath(meta.project, meta.id), doc);
      return doc;
    },

    async writeChunk(project, id, seq, entries, pages) {
      await writeJson(chunkPath(project, id, seq), entries);
      if (pages?.length) await writeJson(pagePath(project, id, seq), pages);
    },

    async finishCapture(project, id, patch) {
      const current = await readJson<CaptureMeta>(metaPath(project, id));
      if (!current) return null;
      const next: CaptureMeta = { ...current, ...patch, status: 'finished' };
      await writeJson(metaPath(project, id), next);
      return next;
    },

    async listCaptures(project, limit, before) {
      const all = await listUnder(project ? join(root, project) : root);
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
        pageOf(metaPaths, limit, before).map((p) => readJson<CaptureMeta>(abs(p))),
      );
      return metas
        .filter((m): m is CaptureMeta => Boolean(m))
        .map((m) => ({ ...m, bytes: bytesByDir.get(`${ROOT}/${m.project}/${m.id}`) ?? 0 }));
    },

    async listProjects(): Promise<ProjectSummary[]> {
      return summariseProjects(await listUnder(root));
    },

    readMeta(project, id) {
      return readJson<CaptureMeta>(metaPath(project, id));
    },

    async readPages(project, id) {
      const files = await listUnder(join(dir(project, id), 'pages'));
      const all: Record<string, unknown>[] = [];
      for (const file of files) {
        all.push(...((await readJson<Record<string, unknown>[]>(abs(file.pathname))) ?? []));
      }
      return dedupePages(all);
    },

    async chunkKeys(project, id) {
      return (await listUnder(join(dir(project, id), 'chunks'))).map((f) => f.pathname);
    },

    async readChunk(key) {
      return (await readJson<HarEntry[]>(abs(key))) ?? [];
    },

    async readChunkText(key) {
      const path = abs(key);
      if (!inside(path)) return '';
      return readFile(path, 'utf8').catch(() => '');
    },

    async deleteCapture(project, id) {
      const target = dir(project, id);
      if (!inside(target)) return 0;
      const files = await listUnder(target);
      if (!files.length) return 0;
      await rm(target, { recursive: true, force: true });
      // A project exists exactly as long as it has captures, so an empty
      // directory would list as a phantom project. rmdir rather than rm: it
      // refuses a directory that still holds another capture.
      await rmdir(join(root, project)).catch(() => {});
      return files.length;
    },
  };
}
