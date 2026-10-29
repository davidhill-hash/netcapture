// Types of snapshot-folder.mjs, written by hand (see normalise.d.mts).

/** The Content-Security-Policy every document of a snapshot folder carries. */
export declare const SNAPSHOT_CSP: string;

/** The extension a file of `mimeType` is named with. */
export declare function extensionOf(mimeType: string): string;

/** Where a resource at `url` is in a snapshot's documents, or null for a URL that is not http(s). */
export declare function resourcePath(url: string): string | null;

/** A path of the resource layout after its `w/`, and a real query, as a browser asks for it; null for one that leads out of `w/`. */
export declare function layoutKey(path: string, query?: string): string | null;

/** A stylesheet of a snapshot's resource map as the snapshot viewer serves it: every URL it names as `prefix` and its path of the layout. */
export declare function layoutSheet(text: string, base: string, prefix: string): string;

/** A snapshot's document as the snapshot viewer serves it: no <meta http-equiv>, and no live link. */
export declare function inertDocument(text: string): string;

/** The URL a path of the resource layout stands for, and its fragment, or null. */
export declare function originalUrl(path: string): [string, string] | null;

/** What a snapshot event's detail names. */
export declare function snapshotParts(event: unknown): {
  docs: { path: number[]; url: string; digest: string }[];
  parts: { digest: string; mimeType: string }[];
  resources: Map<string, { digest: string; mimeType: string; final?: string }>;
};

/** A body another capture of the project stored for a URL. */
export interface FallbackHit {
  digest: string;
  mimeType: string;
  capture: string;
}

/** A snapshot's folder, as files to write or zip. */
export interface SnapshotFolder {
  files: { path: string; bytes: Uint8Array }[];
  index: string;
  frames: number;
  resources: number;
  fromOther: Map<string, number>;
  missing: string[];
  bytes: number;
}

/** Build the folder of a snapshot event, as view=event gives it. */
export declare function buildSnapshotFolder(
  event: unknown,
  options: {
    blob: (digest: string) => Promise<Uint8Array | null>;
    fallback?: ((urls: string[]) => Promise<Map<string, FallbackHit> | null>) | null;
    urls?: 'folder' | 'original';
    capture?: string | null;
  },
): Promise<SnapshotFolder>;

/** A snapshot's documents as a WACZ holds them: the resource layout absolute, parts as data: URLs, frames named by `name`. */
export declare function archiveDocuments(
  event: unknown,
  options: {
    blob: (digest: string) => Promise<Uint8Array | null>;
    name: (doc: { path: number[]; url: string; digest: string }) => string;
  },
): Promise<{ docs: { path: number[]; url: string; html: string; text: string }[]; parts: number; missing: number } | null>;
