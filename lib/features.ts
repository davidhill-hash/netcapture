// The optional protocol features this server implements, which of them it
// advertises, and what two of them accept: `policy`, a start's policy, and
// `events`, a finish's count of events (docs/protocol.md, Features). What
// `blobs` accepts is in lib/blobs.ts.
//
// A feature is a bundle of behaviour that a client uses only when the
// handshake lists it. The operator chooses what is listed:
//
//   NETCAPTURE_FEATURES unset or blank   the defaults: every feature this server
//                                        implements, except blobs
//   NETCAPTURE_FEATURES=none             none
//   NETCAPTURE_FEATURES=policy           those named, if this server implements them
//
// Blobs are listed only when the operator names them, on every storage.
// Listed, they change what the server stores: chunks and events compressed,
// and bodies kept as blobs, which a release without the feature cannot read,
// so that a deployment that has listed them cannot be rolled back to one
// (docs/self-hosting.md, Upgrades). That is for its operator to choose, not
// for an upgrade. On Vercel Blob they are to stay off unless named whatever
// the filesystem comes to do: they multiply the storage operations a
// recording costs, and a Hobby store that goes over its monthly allowance is
// locked for 30 days (docs/self-hosting.md, Blobs on Vercel).
//
// A feature that is not advertised is not used either: the server behaves as
// one without it, which ignores a start's policy and a chunk's events, as it
// ignores any field it does not recognise, does not know the views events,
// event, blob and blobs, puts no blob back into a read, and answers the ops
// have and blob as ops it does not know.

import { MAX_POLICY_BYTES } from './protocol';

/** Every optional feature this server implements, in the order it lists them. */
export const IMPLEMENTED_FEATURES: readonly string[] = ['policy', 'events', 'blobs'];

/** The two backends lib/store.ts chooses between. */
export type StorageKind = 'filesystem' | 'vercel-blob';

/**
 * The backend this deployment stores captures in: a directory when
 * NETCAPTURE_DIR is set, Vercel Blob otherwise. lib/store.ts picks its store
 * by this.
 */
export function storageKind(): StorageKind {
  return process.env.NETCAPTURE_DIR ? 'filesystem' : 'vercel-blob';
}

/** The features this server implements and advertises only when NETCAPTURE_FEATURES names them. */
const NAMED_ONLY: readonly string[] = ['blobs'];

/**
 * What the server advertises when NETCAPTURE_FEATURES does not say: every
 * feature it implements but blobs, whatever its storage.
 */
export function defaultFeatures(implemented: readonly string[] = IMPLEMENTED_FEATURES): string[] {
  return implemented.filter((name) => !NAMED_ONLY.includes(name));
}

/**
 * What NETCAPTURE_FEATURES asks for, resolved against what the server
 * implements: the features to advertise, in the server's order, and the names
 * asked for that it does not implement, for a warning. Unset or blank, it is
 * `defaults`. Names are exact; only `none` is read without regard to case.
 */
export function resolveFeatures(
  raw: string | undefined,
  implemented: readonly string[] = IMPLEMENTED_FEATURES,
  defaults: readonly string[] = implemented,
): { features: string[]; ignored: string[] } {
  const names = (raw ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.length) return { features: [...defaults], ignored: [] };
  if (names.length === 1 && names[0]!.toLowerCase() === 'none') return { features: [], ignored: [] };
  return {
    features: implemented.filter((name) => names.includes(name)),
    ignored: [...new Set(names.filter((name) => !implemented.includes(name)))],
  };
}

let advertised: { setting: string | undefined; features: string[] } | null = null;

/**
 * The features this server advertises, as NETCAPTURE_FEATURES asks. Resolved
 * once for each setting, which a deployment never changes, with a warning for
 * every name it does not implement, so that a typo does not silently turn a
 * feature off.
 */
export function advertisedFeatures(): string[] {
  const setting = process.env.NETCAPTURE_FEATURES;
  if (!advertised || advertised.setting !== setting) {
    const { features, ignored } = resolveFeatures(setting, IMPLEMENTED_FEATURES, defaultFeatures());
    if (ignored.length) {
      console.warn(
        `[netcapture] NETCAPTURE_FEATURES names ${ignored.join(', ')}, which this server does not implement; ` +
          `it advertises ${features.length ? features.join(', ') : 'no features'}`,
      );
    }
    advertised = { setting, features };
  }
  return advertised.features;
}

/** Whether this server advertises, and so uses, the `events` feature. */
export const eventsAdvertised = (): boolean => advertisedFeatures().includes('events');

/** Whether this server advertises, and so uses, the `blobs` feature. */
export const blobsAdvertised = (): boolean => advertisedFeatures().includes('blobs');

/**
 * A finish's `events`, the number of events its client sent, as it is
 * stored: an integer of 0 or more. Anything else is undefined, and leaves the
 * stored count as it was: a finish is never refused for it.
 */
export function acceptEventCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * A start's `policy` as it is stored: a plain object whose compact JSON is at
 * most MAX_POLICY_BYTES bytes in UTF-8. Anything else is undefined, and is
 * dropped without an error: a client that sent it is never refused for it.
 */
export function acceptPolicy(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  return bytes <= MAX_POLICY_BYTES ? (value as Record<string, unknown>) : undefined;
}
