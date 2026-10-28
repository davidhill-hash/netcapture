// What the `blobs` feature accepts (docs/protocol.md, Feature `blobs`): the
// digests of a `have`, and the payload of a `blob`, decoded and checked
// against the digest it claims before anything is stored. Pure functions, with
// no storage and no SDK, so that they are tested on their own
// (lib/tests/blobs.test.mjs).
//
// A blob is a body, or another large value, stored once per project under the
// SHA-256 of its bytes. A server never stores bytes at an address they do not
// hash to: dedupe makes a corrupt object sticky, since every later `have`
// would report it present, so the check comes before the write.

import { createHash } from 'node:crypto';

import { MAX_HAVE_DIGESTS } from './protocol';

/** `sha256:` and 64 lowercase hex digits: the only form of digest the protocol has. */
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Whether `value` is a digest as the protocol writes one. */
export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST.test(value);
}

/** The digest of `bytes`, as the protocol writes one. */
export function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/**
 * The digests a `have` asks about, each once, in the order first given; null
 * for anything but a list of at most MAX_HAVE_DIGESTS digests, which the
 * route refuses with 400. An empty list asks about none.
 */
export function haveDigests(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_HAVE_DIGESTS || !value.every(isDigest)) return null;
  return [...new Set(value)];
}

/** A `blob` the route stores: its digest, its bytes, and whether it came as text. */
export interface BlobUpload {
  digest: string;
  bytes: Uint8Array;
  text: boolean;
}

/** Base64 as RFC 4648 section 4 writes it, padded: what decodes and encodes back to itself. */
function base64Bytes(data: string): Uint8Array | null {
  const bytes = Buffer.from(data, 'base64');
  return bytes.toString('base64') === data ? bytes : null;
}

/**
 * A `blob` op's payload, decoded and checked, or the reason it is refused
 * with 400. The bytes are the UTF-8 encoding of `text`, or `data` decoded
 * from base64; exactly one of the two is sent. They must be `bytes` long and
 * hash to `digest`. A text that is not well-formed Unicode has no UTF-8
 * encoding to hash, and is refused rather than stored with replacement
 * characters a client did not hash.
 */
export function blobUpload(payload: Record<string, unknown>): BlobUpload | { error: string } {
  const { digest, bytes: length } = payload;
  if (!isDigest(digest)) return { error: 'digest must be sha256: and 64 lowercase hex digits' };
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return { error: 'bytes must be an integer of 0 or more' };
  const hasText = Object.hasOwn(payload, 'text');
  const hasData = Object.hasOwn(payload, 'data');
  if (hasText === hasData) return { error: 'a blob carries text or data, not both and not neither' };
  let bytes: Uint8Array | null;
  if (hasText) {
    const { text } = payload;
    if (typeof text !== 'string') return { error: 'text must be a string' };
    // \p{Cs} matches a surrogate only when it is not one of a pair.
    if (/\p{Cs}/u.test(text)) return { error: 'text is not well-formed Unicode' };
    bytes = Buffer.from(text, 'utf8');
  } else {
    const { data } = payload;
    bytes = typeof data === 'string' ? base64Bytes(data) : null;
    if (!bytes) return { error: 'data must be base64' };
  }
  if (bytes.length !== length) return { error: `the payload is ${bytes.length} bytes, not ${length}` };
  if (digestOf(bytes) !== digest) return { error: 'the payload does not hash to its digest' };
  return { digest, bytes, text: hasText };
}
