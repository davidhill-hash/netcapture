// The safe snapshot viewer (design 10.3): what GET /view-token gives the web
// UI for one snapshot event, and what the routes under /view/<token>/ serve
// of that event and of nothing else. The application's only: the reference
// server has no viewer, and neither is part of the protocol.
//
//   GET /view-token?project=&id=&seq=&event=   with the secret: a token for
//        one snapshot event, `seq` the seq of its events file and `event` its
//        id, as view=events gives them; the frames to show, and the base of
//        its URLs
//   GET /view/<token>/s/<hex>                 a document of the event: its
//        top frame's, or one of its frames'
//   GET /view/<token>/b/<hex>.<ext>           one of its parts: a stylesheet
//        or a canvas image the serializer hoisted out of a document
//   GET /view/<token>/w/<scheme>/<host><path> one of its resources: a
//        stylesheet, an image, a font or a media file its resource map names
//        (a `?query` on the request read as the %3F the layout writes)
//
// The first request for a token reads its event's one events file
// (readSeqEvents) and keeps what the event names in this instance's memory
// for a minute, so that a deleted capture stops being read; every route then
// finds what it serves there and nowhere else, without searching the capture.
// A digest or a URL the event does not name is 404, and so is a resource of a type
// that is not a stylesheet's, an image's, a font's or a media file's, such
// as a document, a script, JSON or text: what a token reads is what the
// page drew, never its API bodies. Each response is one blob read.
//
// Every response of these routes carries viewCsp() (lib/security-headers.mjs), a sandbox
// that lets the snapshot load only the token's own paths, nosniff, no
// Referer and no DNS prefetch, and with a body Cache-Control: private,
// max-age=900, immutable, as everything is addressed by its digest. A
// document is served without a <meta http-equiv> or a live link
// (inertDocument()), a stylesheet of the resource map with the URLs it names
// in the resource layout (layoutSheet()), and the rest as stored. All but a
// document are attachments, which what loads them takes no notice of: opened
// by itself one is saved, as an SVG, or any type of +xml, is a document too,
// with links no policy stops. Fonts load as CORS requests from the sandbox's
// opaque origin, so every response allows any origin to read it: what it
// holds is the token's to give anyway.

import 'server-only';

import type { Readable } from 'node:stream';

import { inertDocument, layoutKey, layoutSheet, resourcePath, snapshotParts } from '../cli/lib/snapshot-folder.mjs';
import { RESPONSE_HEADERS } from './protocol';
import { viewCsp, viewOriginOf } from './security-headers.mjs';
import { DEFAULT_PROJECT, safeName, StorageBusy } from './storage/shared';
import type { CaptureStore } from './storage/types';
import { isEventId, makeViewToken, readViewToken, type ViewClaims } from './view-token';

/** The Cache-Control of every response of the viewer with a body: one token's, addressed by digest. */
export const VIEW_CACHE_CONTROL = 'private, max-age=900, immutable';

/** The types of what a snapshot draws: a stylesheet's, a font's, an image's or a media file's (extension/snapshots.js, ASSET_MIME). */
const ASSET_MIME = /^(?:text\/css|font\/|image\/|audio\/|video\/|application\/(?:font-|x-font-|vnd\.ms-fontobject))/;
/** A MIME type's essence, as one is written: what the viewer may send as a Content-Type. */
const ESSENCE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
/** A type a stylesheet, font or image is sent with by servers that say nothing of what it is. */
const UNTYPED = new Set(['', 'application/octet-stream', 'binary/octet-stream']);
const HEX = /^[0-9a-f]{64}$/;
/**
 * The largest stylesheet of a resource map that is rewritten: one larger is
 * served as stored, which the policy keeps from loading what it names, so that
 * no page can make a request of this server hold that much in memory.
 */
export const LAYOUT_SHEET_BYTES = 5_000_000;

/** What one of the event's documents, parts and resources is served as. */
interface Served {
  digest: string;
  type: string;
  /** For a stylesheet of the resource map: the URL its own URLs resolve against. */
  sheet?: string;
}

/** What a token may read: the event's documents, parts and resources, each by what a request names it by. */
export interface Viewable {
  docs: Map<string, Served>;
  parts: Map<string, Served>;
  resources: Map<string, Served>;
  /** The documents, top frame's first, with their frame paths and URLs, for the web UI. */
  frames: { path: number[]; url: string; hex: string }[];
  viewport: { w: number; h: number } | null;
}

/** A MIME type's essence, lower-cased. */
const essenceOf = (mimeType: string) => mimeType.split(';')[0]!.trim().toLowerCase();

/**
 * The Content-Type a resource of the map is sent with: its own for a
 * stylesheet, a font, an image or a media file, application/octet-stream for
 * one that came without a type, as fonts often do, and null for any other,
 * which is not served.
 */
export function resourceType(mimeType: string): string | null {
  const essence = essenceOf(mimeType);
  if (UNTYPED.has(essence)) return 'application/octet-stream';
  if (!ESSENCE.test(essence) || !ASSET_MIME.test(essence)) return null;
  return essence === 'text/css' ? 'text/css; charset=utf-8' : essence;
}

/** The Content-Type a part is sent with: a stylesheet's or an image's, or null. */
function partType(mimeType: string): string | null {
  const essence = essenceOf(mimeType);
  if (essence === 'text/css') return 'text/css; charset=utf-8';
  return ESSENCE.test(essence) && essence.startsWith('image/') ? essence : null;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * What a snapshot event names, as the viewer serves it, or null for an
 * event that is not a snapshot or names no top document. What is
 * malformed is left out (snapshotParts()), and so is a part or a resource
 * of a type the viewer does not serve.
 */
export function viewableOf(event: unknown): Viewable | null {
  if (!isObject(event) || event.kind !== 'snapshot') return null;
  const { docs, parts, resources } = snapshotParts(event);
  if (!docs.length || docs[0]!.path.length) return null;
  const out: Viewable = { docs: new Map(), parts: new Map(), resources: new Map(), frames: [], viewport: null };
  for (const doc of docs) {
    const hex = doc.digest.slice(7);
    if (!out.docs.has(hex)) out.frames.push({ path: doc.path, url: doc.url, hex });
    out.docs.set(hex, { digest: doc.digest, type: 'text/html; charset=utf-8' });
  }
  for (const part of parts) {
    const type = partType(part.mimeType);
    if (type) out.parts.set(part.digest.slice(7), { digest: part.digest, type });
  }
  for (const [url, resource] of resources) {
    const type = resourceType(resource.mimeType);
    const path = resourcePath(url);
    const key = path ? layoutKey(path.slice('../w/'.length)) : null;
    if (!type || !key || out.resources.has(key)) continue;
    out.resources.set(key, { digest: resource.digest, type, ...(type.startsWith('text/css') ? { sheet: resource.final ?? url } : {}) });
  }
  const viewport = isObject(event.detail) && isObject(event.detail.viewport) ? event.detail.viewport : null;
  const w = Number(viewport?.w);
  const h = Number(viewport?.h);
  if (Number.isFinite(w) && Number.isFinite(h) && w >= 1 && h >= 1 && w <= 100_000 && h <= 100_000) out.viewport = { w: Math.round(w), h: Math.round(h) };
  return out;
}

/**
 * What `rest`, the path of a request after /view/<token>/, names of the
 * event, and `search` its query: a document (`s/<hex>`), a part
 * (`b/<hex>.<ext>`) or a resource (`w/...`, its query, should it have a real
 * one, read as the %3F the layout writes). Null for what the event does not
 * name.
 */
export function viewTarget(viewable: Viewable, rest: string, search = ''): Served | null {
  const doc = /^s\/([0-9a-f]{64})$/.exec(rest);
  if (doc) return viewable.docs.get(doc[1]!) ?? null;
  const part = /^b\/([0-9a-f]{64})\.[a-z0-9]{1,8}$/.exec(rest);
  if (part) return viewable.parts.get(part[1]!) ?? null;
  if (!rest.startsWith('w/')) return null;
  const key = layoutKey(rest.slice(2), search);
  return key === null ? null : (viewable.resources.get(key) ?? null);
}

// --- the event, kept for its tokens ---------------------------------------------------

/** The most events kept in an instance's memory. */
const KEPT = 100;
/**
 * How long, in ms, what an instance read of an event is used before it is
 * read again: long enough for one page to load on one read of its events
 * file, and all the time a token can go on reading a capture deleted through
 * another instance, which has no way to say so to this one.
 */
export const VIEWABLE_KEPT_MS = 60_000;
/** What this instance has read, by project, capture, seq and event id: what they name, and when it was read. */
const kept = new Map<string, { read: Promise<Viewable | null>; at: number }>();

/** The snapshot event of `list` a token names: the first of kind snapshot with that id. */
const eventIn = (list: unknown[] | null, event: string) => list?.find((e) => isObject(e) && e.kind === 'snapshot' && e.id === event) ?? null;

/** The event a token names. */
type EventClaims = Pick<ViewClaims, 'project' | 'id' | 'seq' | 'event'>;
const keptKey = ({ project, id, seq, event }: EventClaims) => [project, id, seq, event].join('\n');

/**
 * What an event makes viewable, read from its events file and kept for the
 * requests that follow; null when its capture has no such snapshot. Not
 * kept: an event not found, which an upload may still bring, and a read that
 * failed.
 */
function readViewable(store: CaptureStore, claims: EventClaims, now: number): Promise<Viewable | null> {
  const key = keptKey(claims);
  const entry = { read: store.readSeqEvents(claims.project, claims.id, claims.seq).then((list) => viewableOf(eventIn(list, claims.event))), at: now };
  kept.set(key, entry);
  while (kept.size > KEPT) kept.delete(kept.keys().next().value!);
  const drop = () => {
    if (kept.get(key) === entry) kept.delete(key);
  };
  entry.read.then((viewable) => viewable ?? drop(), drop);
  return entry.read;
}

/** What the event a token names makes viewable: from this instance's memory for VIEWABLE_KEPT_MS, the requests of one page sharing one read. */
async function viewableFor(store: CaptureStore, claims: ViewClaims, now: number): Promise<Viewable | null> {
  for (const [key, entry] of kept) if (now - entry.at >= VIEWABLE_KEPT_MS) kept.delete(key);
  return kept.get(keptKey(claims))?.read ?? readViewable(store, claims, now);
}

/** Forget what this instance read of a capture, which was deleted: its tokens read nothing from here on. */
export function forgetCapture(project: string, id: string): void {
  const prefix = `${project}\n${id}\n`;
  for (const key of kept.keys()) if (key.startsWith(prefix)) kept.delete(key);
}

/** Forget every event kept, as a new instance would: for tests. */
export function forgetViewables(): void {
  kept.clear();
}

// --- the responses ------------------------------------------------------------------

/**
 * The origin a request reached the server at, as its browser sees it: by
 * X-Forwarded-Host and X-Forwarded-Proto behind a proxy, as the extension's
 * download is configured (docs/self-hosting.md, Reverse proxies), or by its
 * Host and URL; null for one that is not an http(s) origin.
 */
export function requestOrigin(req: Request): string | null {
  const url = new URL(req.url);
  const host = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() || req.headers.get('host') || url.host;
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.slice(0, -1);
  return viewOriginOf(`${proto}://${host}`);
}

/** The headers of a response of the viewer: `policy` its CSP, with `cache` its Cache-Control. */
function viewHeaders(policy: string, type: string, cache: string): Record<string, string> {
  return {
    'Content-Type': type,
    'Content-Security-Policy': policy,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Access-Control-Allow-Origin': '*',
    'X-DNS-Prefetch-Control': 'off',
    'Cache-Control': cache,
  };
}

/** The policy of a refusal of a token that is no token: viewCsp() with nothing to load. */
const REFUSED_CSP = "sandbox; default-src 'none'; form-action 'none'; base-uri 'none'";

/** A refusal or a failure of the viewer: text, never kept, with the policy it has. */
const refusal = (status: number, text: string, policy = REFUSED_CSP, extra: Record<string, string> = {}) =>
  new Response(`${text}\n`, { status, headers: { ...viewHeaders(policy, 'text/plain; charset=utf-8', 'no-store'), ...extra } });

/** A stream's bytes, whole. */
async function bytesOf(source: Readable): Promise<Buffer> {
  const pieces: Buffer[] = [];
  try {
    for await (const piece of source) pieces.push(Buffer.isBuffer(piece) ? piece : Buffer.from(piece as Uint8Array));
  } finally {
    source.destroy();
  }
  return Buffer.concat(pieces);
}

/** A stream as a response's body: `pieces`, its iterator, after `head`, which were read from it. */
function bodyOf(source: Readable, pieces: AsyncIterator<Uint8Array> = source[Symbol.asyncIterator](), head: Uint8Array[] = []): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const held = head.shift();
      if (held) return controller.enqueue(held);
      try {
        const { value, done } = await pieces.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      source.destroy();
    },
  });
}

/**
 * The bytes of `source` when they come to `limit` at most; otherwise a body
 * of the stream, with no more of it read into memory than the limit.
 */
async function withinLimit(source: Readable, limit: number): Promise<Buffer | ReadableStream<Uint8Array>> {
  const pieces: AsyncIterator<Uint8Array> = source[Symbol.asyncIterator]();
  const head: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await pieces.next();
    if (done) return Buffer.concat(head);
    head.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
    size += value.length;
    if (size > limit) return bodyOf(source, pieces, head);
  }
}

/** What a route of the viewer needs: the store, the secret, whether the server serves snapshots now, and the time. */
export interface ViewDeps {
  store: CaptureStore;
  secret: string | undefined;
  /** Whether the server offers the events and blobs features, without which it serves no snapshot. */
  serves: boolean;
  now?: number;
}

/** GET /view/<token>/...: one of the token's event's documents, parts or resources, or why not. */
export async function viewResponse(req: Request, { store, secret, serves, now = Date.now() }: ViewDeps): Promise<Response> {
  const url = new URL(req.url);
  const m = /^\/view\/([^/]+)\/(.+)$/.exec(url.pathname);
  const claims = m ? readViewToken(m[1], secret, now) : null;
  if (!m || !claims) return refusal(403, 'this view token is not one this server made, or it has expired');
  const token = m[1]!;
  const origin = requestOrigin(req);
  if (!origin) return refusal(400, 'the request names no origin this server can be reached at');
  const policy = viewCsp({ origin, token });
  if (!serves) return refusal(404, 'this server does not serve snapshots now', policy);
  try {
    const viewable = await viewableFor(store, claims, now);
    const target = viewable ? viewTarget(viewable, m[2]!, url.search) : null;
    if (!target) return refusal(404, 'not part of this snapshot', policy);
    const source = await store.readBlob(claims.project, target.digest);
    if (!source) return refusal(404, 'the server lacks this part of the snapshot', policy);
    const headers = viewHeaders(policy, target.type, VIEW_CACHE_CONTROL);
    if (target.type.startsWith('text/html')) {
      return new Response(inertDocument((await bytesOf(source)).toString('utf8')), { headers });
    }
    headers['Content-Disposition'] = 'attachment';
    if (target.sheet) {
      const sheet = await withinLimit(source, LAYOUT_SHEET_BYTES);
      return new Response(Buffer.isBuffer(sheet) ? layoutSheet(sheet.toString('utf8'), target.sheet, `/view/${token}/w/`) : sheet, { headers });
    }
    return new Response(bodyOf(source), { headers });
  } catch (err) {
    if (err instanceof StorageBusy) {
      const retryAfter = Math.max(1, Math.ceil(err.retryAfter));
      return refusal(503, 'storage is busy', policy, { 'Retry-After': String(retryAfter) });
    }
    console.error('[view] read', claims.project, claims.id, err);
    return refusal(502, 'read failed', policy);
  }
}

/** The seq a request names: an integer of 1 or more, written as one, or null. */
const seqParam = (raw: string | null) => (raw && /^[1-9][0-9]{0,15}$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null);

/** What GET /view-token needs: ViewDeps, whether the request carries the secret, and the view origin when one is set. */
export interface TokenDeps extends ViewDeps {
  authorized: boolean;
  viewOrigin: string | null;
}

/**
 * GET /view-token: with the secret, a token for one snapshot event of a
 * capture, and what the web UI shows it with: { token, expires, base,
 * frames: [{ path, url, src }], viewport }, `base` where the token's URLs
 * begin, on the view origin when NETCAPTURE_VIEW_ORIGIN sets one, and each
 * frame's `src` the URL of its document, to open at its scroll position.
 */
export async function viewTokenResponse(req: Request, { store, secret, serves, authorized, viewOrigin, now = Date.now() }: TokenDeps): Promise<Response> {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: RESPONSE_HEADERS });
  if (!authorized || !secret) return json({ error: 'unauthorized' }, 401);
  if (!serves) return json({ error: 'this server does not serve snapshots now (it lists no events or blobs feature)' }, 404);
  const query = new URL(req.url).searchParams;
  const project = safeName(query.get('project'), DEFAULT_PROJECT);
  const id = safeName(query.get('id'));
  const seq = seqParam(query.get('seq'));
  const event = query.get('event');
  if (!project || !id) return json({ error: 'bad id' }, 400);
  if (seq === null) return json({ error: 'seq must be an integer of 1 or more' }, 400);
  if (!isEventId(event)) return json({ error: 'event must be the id of a snapshot event' }, 400);
  try {
    // Always read, so that no token is given for what has gone; what it read serves the frame's first requests.
    const viewable = await readViewable(store, { project, id, seq, event }, now);
    if (!viewable) return json({ error: 'no such snapshot' }, 404);
    const { token, expires } = makeViewToken({ project, id, seq, event }, secret, now);
    const base = `${viewOrigin ?? ''}/view/${token}/`;
    return json({
      token,
      expires: expires.toISOString(),
      base,
      frames: viewable.frames.map(({ path, url, hex }) => ({ path, url, src: `${base}s/${hex}` })),
      viewport: viewable.viewport,
    });
  } catch (err) {
    if (err instanceof StorageBusy) {
      const retryAfter = Math.max(1, Math.ceil(err.retryAfter));
      return Response.json({ error: 'storage is busy', retryAfter }, { status: 503, headers: { ...RESPONSE_HEADERS, 'Retry-After': String(retryAfter) } });
    }
    console.error('[view-token] read', project, id, err);
    return json({ error: 'read failed' }, 502);
  }
}

let warned = false;

/**
 * The view origin NETCAPTURE_VIEW_ORIGIN sets, or null, with a warning in
 * the log, once, when it is set to something that is not an origin.
 */
export function configuredViewOrigin(): string | null {
  const raw = process.env.NETCAPTURE_VIEW_ORIGIN;
  const origin = viewOriginOf(raw);
  if (raw?.trim() && !origin && !warned) {
    warned = true;
    console.warn(`[netcapture] NETCAPTURE_VIEW_ORIGIN is not an http(s) origin (${JSON.stringify(raw)}); the snapshot viewer is served from this server's own origin`);
  }
  return origin;
}
