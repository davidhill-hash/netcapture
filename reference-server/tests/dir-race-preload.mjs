// Preloaded (node --import) into a server that blob-sweep.test.mjs starts
// itself, to make one race happen on demand: a sweep removing the blob
// directories it left empty (a shard, tmp/, the project's own) while an
// upload to the project makes them. A recursive mkdir() that finds a
// directory gone between making it and checking it fails, with ENOENT, or on
// macOS sometimes ENOTDIR, though the upload did nothing wrong.
//
// In a project whose name begins with "dir-race-", the first mkdir() of each
// directory under blobs/ makes it, removes it as such a sweep would, and
// fails as mkdir() then does: ENOENT for a shard, ENOTDIR for tmp/. Every
// other call is mkdir() as it is. Both servers import mkdir from
// node:fs/promises, whose bindings syncBuiltinESMExports() points at this one.

import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename, sep } from 'node:path';

const require = createRequire(import.meta.url);
const fsp = require('node:fs/promises');
const { mkdir: realMkdir, rmdir } = fsp;
const MARK = `${sep}blobs${sep}dir-race-`;
const failed = new Set();

fsp.mkdir = async function mkdir(path, options) {
  const made = await realMkdir(path, options);
  const target = String(path);
  if (!target.includes(MARK) || failed.has(target)) return made;
  failed.add(target);
  await rmdir(target).catch(() => {});
  const code = basename(target) === 'tmp' ? 'ENOTDIR' : 'ENOENT';
  throw Object.assign(new Error(`${code}: removed while it was made (dir-race-preload.mjs), mkdir '${target}'`), {
    code,
    syscall: 'mkdir',
    path: target,
  });
};
syncBuiltinESMExports();
