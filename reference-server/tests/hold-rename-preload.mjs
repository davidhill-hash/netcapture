// Preloaded (node --import) into a server that blob-sweep.test.mjs starts
// itself, to hold a write where no request can: after its operation has begun,
// and before what it stores lands. That is what a sweep has to wait out, and
// from outside a server a test can only make a write in the gaps between
// requests, which never shows it.
//
// NETCAPTURE_TEST_HOLD names a directory. While a file <project>.refs is in it,
// a rename of a refs file of that project waits, and while a file
// <project>.blob is, a rename of a blob of it; each first writes a file of the
// same name ending in .held, which says that it is waiting. Removing the file
// lets it go on. Every other rename is rename() as it is. Both servers import
// rename from node:fs/promises, whose bindings syncBuiltinESMExports() points
// at this one.

import { existsSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const fsp = require('node:fs/promises');
const { rename: realRename } = fsp;
const DIR = process.env.NETCAPTURE_TEST_HOLD;

/** The name of the file that holds a rename to `path`, or null for a path of neither kind. */
function holdOf(path) {
  const target = String(path);
  const refs = /[\\/]captures[\\/]([^\\/]+)[\\/][^\\/]+[\\/]refs[\\/]/.exec(target);
  if (refs) return `${refs[1]}.refs`;
  const blob = /[\\/]blobs[\\/]([^\\/]+)[\\/]sha256[\\/]/.exec(target);
  return blob ? `${blob[1]}.blob` : null;
}

fsp.rename = async function rename(from, to) {
  const hold = DIR ? holdOf(to) : null;
  if (hold && existsSync(join(DIR, hold))) {
    writeFileSync(join(DIR, `${hold}.held`), '');
    while (existsSync(join(DIR, hold))) await new Promise((done) => setTimeout(done, 5));
  }
  return realRename(from, to);
};
syncBuiltinESMExports();
