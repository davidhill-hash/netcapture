// CaptureStore backed by Vercel Blob. A capture is a set of objects, not one
// file:
//
//   captures/<project>/<id>/meta.json          what this recording is
//   captures/<project>/<id>/chunks/000001.json a batch of HAR entries, as uploaded
//   captures/<project>/<id>/pages/000001.json  the navigations in that batch
//
// Chunking keeps a capture readable while it is still recording, limits a
// failed upload to one retry, and keeps reassembly a concatenation in sequence
// order rather than a parse. Everything is written with access:'private': a HAR
// holds live session cookies, so these objects must not be fetchable by URL.

import 'server-only';

import { del, get, list, put } from '@vercel/blob';

import { dedupePages, pad, pageOf, ROOT, summariseProjects } from './shared';
import type { CaptureMeta, CaptureStore, HarEntry, ProjectSummary } from './types';

const dir = (project: string, id: string) => `${ROOT}/${project}/${id}`;
const metaPath = (project: string, id: string) => `${dir(project, id)}/meta.json`;
const chunkPath = (project: string, id: string, seq: number) =>
  `${dir(project, id)}/chunks/${pad(seq)}.json`;
const pagePath = (project: string, id: string, seq: number) =>
  `${dir(project, id)}/pages/${pad(seq)}.json`;

async function readJson<T>(pathname: string): Promise<T | null> {
  try {
    // useCache:false: a capture is read while it is still recording, so a
    // cached listing or chunk would yield a truncated HAR.
    const result = await get(pathname, { access: 'private', useCache: false });
    if (!result || result.statusCode !== 200 || !result.stream) return null;
    return JSON.parse(await new Response(result.stream).text()) as T;
  } catch (err) {
    const message = String(err);
    if (!/not found|404/i.test(message)) console.warn('[store] read failed:', pathname, message);
    return null;
  }
}

// addRandomSuffix:false with allowOverwrite:true makes a write idempotent on
// its pathname, so a retried chunk replaces itself instead of adding a copy.
async function writeJson(pathname: string, value: unknown): Promise<void> {
  await put(pathname, JSON.stringify(value), {
    access: 'private',
    contentType: 'application/json',
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 0,
  });
}

async function listUnder(prefix: string) {
  const found: { pathname: string; size: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix, cursor, limit: 1000 });
    for (const blob of page.blobs) found.push({ pathname: blob.pathname, size: blob.size });
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return found.sort((a, b) => a.pathname.localeCompare(b.pathname));
}

export const blobStore: CaptureStore = {
  name: 'vercel-blob',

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
    const all = await listUnder(project ? `${ROOT}/${project}/` : `${ROOT}/`);
    const bytesByDir = new Map<string, number>();
    const metaPaths: string[] = [];
    for (const blob of all) {
      const parts = blob.pathname.split('/');
      if (parts.length < 4) continue;
      const key = parts.slice(0, 3).join('/');
      bytesByDir.set(key, (bytesByDir.get(key) ?? 0) + blob.size);
      if (blob.pathname.endsWith('/meta.json')) metaPaths.push(blob.pathname);
    }
    const metas = await Promise.all(pageOf(metaPaths, limit, before).map((p) => readJson<CaptureMeta>(p)));
    return metas
      .filter((m): m is CaptureMeta => Boolean(m))
      .map((m) => ({ ...m, bytes: bytesByDir.get(dir(m.project, m.id)) ?? 0 }));
  },

  async listProjects(): Promise<ProjectSummary[]> {
    return summariseProjects(await listUnder(`${ROOT}/`));
  },

  readMeta(project, id) {
    return readJson<CaptureMeta>(metaPath(project, id));
  },

  async readPages(project, id) {
    const blobs = await listUnder(`${dir(project, id)}/pages/`);
    const all: Record<string, unknown>[] = [];
    for (const blob of blobs) {
      all.push(...((await readJson<Record<string, unknown>[]>(blob.pathname)) ?? []));
    }
    return dedupePages(all);
  },

  async chunkKeys(project, id) {
    return (await listUnder(`${dir(project, id)}/chunks/`)).map((b) => b.pathname);
  },

  async readChunk(key) {
    return (await readJson<HarEntry[]>(key)) ?? [];
  },

  async readChunkText(key) {
    try {
      const result = await get(key, { access: 'private', useCache: false });
      if (!result || result.statusCode !== 200 || !result.stream) return '';
      return await new Response(result.stream).text();
    } catch {
      return '';
    }
  },

  async deleteCapture(project, id) {
    const blobs = await listUnder(`${dir(project, id)}/`);
    if (!blobs.length) return 0;
    for (let i = 0; i < blobs.length; i += 500) {
      await del(blobs.slice(i, i + 500).map((b) => b.pathname));
    }
    return blobs.length;
  },
};
