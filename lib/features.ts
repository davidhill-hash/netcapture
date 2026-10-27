// The optional protocol features this server implements, which of them it
// advertises, and what two of them accept: `policy`, a start's policy, and
// `events`, a finish's count of events (docs/protocol.md, Features).
//
// A feature is a bundle of behaviour that a client uses only when the
// handshake lists it. The operator chooses what is listed:
//
//   NETCAPTURE_FEATURES unset or blank   every feature this server implements
//   NETCAPTURE_FEATURES=none             none
//   NETCAPTURE_FEATURES=policy           those named, if this server implements them
//
// A feature that is not advertised is not used either: the server behaves as
// one without it, which ignores a start's policy and a chunk's events, as it
// ignores any field it does not recognise, and does not know the views
// events and event.

import { MAX_POLICY_BYTES } from './protocol';

/** Every optional feature this server implements, in the order it lists them. */
export const IMPLEMENTED_FEATURES: readonly string[] = ['policy', 'events'];

/**
 * What NETCAPTURE_FEATURES asks for, resolved against what the server
 * implements: the features to advertise, in the server's order, and the names
 * asked for that it does not implement, for a warning. Names are exact; only
 * `none` is read without regard to case.
 */
export function resolveFeatures(
  raw: string | undefined,
  implemented: readonly string[] = IMPLEMENTED_FEATURES,
): { features: string[]; ignored: string[] } {
  const names = (raw ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.length) return { features: [...implemented], ignored: [] };
  if (names.length === 1 && names[0]!.toLowerCase() === 'none') return { features: [], ignored: [] };
  return {
    features: implemented.filter((name) => names.includes(name)),
    ignored: [...new Set(names.filter((name) => !implemented.includes(name)))],
  };
}

let advertised: string[] | null = null;

/**
 * The features this server advertises, as NETCAPTURE_FEATURES asks. Read
 * once per process, with a warning for every name it does not implement, so
 * that a typo does not silently turn a feature off.
 */
export function advertisedFeatures(): string[] {
  if (!advertised) {
    const { features, ignored } = resolveFeatures(process.env.NETCAPTURE_FEATURES);
    if (ignored.length) {
      console.warn(
        `[netcapture] NETCAPTURE_FEATURES names ${ignored.join(', ')}, which this server does not implement; ` +
          `it advertises ${features.length ? features.join(', ') : 'no features'}`,
      );
    }
    advertised = features;
  }
  return advertised;
}

/** Whether this server advertises, and so uses, the `events` feature. */
export const eventsAdvertised = (): boolean => advertisedFeatures().includes('events');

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
