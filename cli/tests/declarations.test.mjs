// The hand-written types of the CLI's shared modules: every module of
// cli/lib has a .d.mts beside it, which declares what the module exports,
// no more and no less. `npm run typecheck` checks the declarations
// themselves, and the web UI's use of them.
//
//   node cli/tests/declarations.test.mjs

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const LIB = fileURLToPath(new URL('../lib/', import.meta.url));

/** The values a declaration file declares: its exported functions, constants and classes, not its types. */
function declared(text) {
  const names = new Set();
  for (const m of text.matchAll(/^export\s+declare\s+(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  return [...names].sort();
}

const modules = readdirSync(LIB).filter((f) => f.endsWith('.mjs'));
check('cli/lib has modules', () => assert.ok(modules.length > 0));
for (const file of modules) {
  const types = join(LIB, file.replace(/\.mjs$/, '.d.mts'));
  check(`${file} has a declaration file`, () => assert.ok(existsSync(types), `no ${types}`));
  if (!existsSync(types)) continue;
  const exported = Object.keys(await import(pathToFileURL(join(LIB, file)).href)).sort();
  check(`${file}: its declarations name what it exports`, () => assert.deepEqual(declared(readFileSync(types, 'utf8')), exported));
}

console.log('declarations');
console.log(results.join('\n'));
