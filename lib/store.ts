// Selects the storage backend for this deployment and re-exports the store API
// the API routes use. Routes talk to a CaptureStore and never to a storage SDK.
//
//   NETCAPTURE_DIR=/var/lib/netcapture   captures on disk, under that directory
//   (unset)                              captures on Vercel Blob

import 'server-only';

import { storageKind } from './features';
import { blobStore } from './storage/blob';
import { createFsStore } from './storage/fs';
import type { CaptureStore } from './storage/types';

export { authorized } from './auth';
export {
  DEFAULT_PROJECT,
  dedupePages,
  harHeader,
  readInOrder,
  safeName,
  StorageBusy,
  summariseProjects,
} from './storage/shared';
export type { CaptureMeta, CaptureStore, HarEntry, ProjectSummary } from './storage/types';

function pickStore(): CaptureStore {
  return storageKind() === 'filesystem' ? createFsStore(process.env.NETCAPTURE_DIR!) : blobStore;
}

export const store: CaptureStore = pickStore();
