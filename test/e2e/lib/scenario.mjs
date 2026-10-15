// What every scenario shares: a run directory, soft checks, reported
// limitations, cleanup, and one machine-readable result line for the runner.
//
//   await scenario('websocket', async (t) => {
//     t.check('the entry has a time', typeof entry.time === 'number', `time ${entry.time}`);
//   });
//
// Checks are soft: a failed check is reported and the scenario goes on, so
// one run shows every check that fails. A thrown error ends the scenario and
// is reported as a failed check of its own. A limitation is behaviour that
// docs/extension.md documents as a Chrome limitation: it is reported with
// whether it showed this run, and never fails the scenario.
//
// The last line printed is `RESULT {json}` with every check, limitation and
// note, which run.mjs reads. The run directory (see processes.mjs) is removed
// when every check passed, unless E2E_KEEP or E2E_OUT is set.

import { rm } from 'node:fs/promises';
import { cleanup, createRunDir } from './processes.mjs';

/** How many times a scenario repeats a race: E2E_ITERATIONS, or `fallback`. */
export function iterations(fallback) {
  const n = Number(process.env.E2E_ITERATIONS);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export async function scenario(name, body) {
  const started = Date.now();
  const ownDir = !process.env.E2E_OUT;
  const dir = await createRunDir(name);
  const checks = [];
  const limitations = [];
  const notes = [];
  let section = '';
  const log = (...args) => console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s]`, ...args);
  const t = {
    name,
    dir,
    log,
    /** Prefix the checks that follow with `[label]`. */
    section(label) {
      section = label;
      log(`--- ${label}`);
    },
    check(checkName, pass, detail = '') {
      const row = { name: section ? `[${section}] ${checkName}` : checkName, pass: Boolean(pass), detail: String(detail) };
      checks.push(row);
      log(`${row.pass ? 'PASS' : 'FAIL'}  ${row.name}${row.detail ? `: ${row.detail}` : ''}`);
      return row.pass;
    },
    /** `showed`: whether the documented limitation showed this run. */
    limitation(limitationName, showed, detail = '') {
      const row = { name: section ? `[${section}] ${limitationName}` : limitationName, showed: Boolean(showed), detail: String(detail) };
      limitations.push(row);
      log(`LIMIT ${row.name}: ${row.showed ? 'showed (expected)' : 'did not show this run'}: ${row.detail}`);
    },
    note(text) {
      notes.push(String(text));
      log(`NOTE  ${text}`);
    },
  };

  log(`${name}: run directory ${dir}`);
  // A promise left without a handler is a mistake in the scenario: reported
  // as a failed check, rather than ending the process before cleanup.
  process.on('unhandledRejection', (err) => t.check('no promise was left rejected without a handler', false, err?.stack || err));
  try {
    await body(t);
  } catch (err) {
    t.check('the scenario ran to the end', false, err?.stack || err);
  } finally {
    await cleanup();
  }

  const failed = checks.filter((c) => !c.pass);
  const passed = checks.length > 0 && failed.length === 0;
  log(`${checks.length - failed.length}/${checks.length} checks passed`);
  for (const c of failed) log(`  failed: ${c.name}`);
  for (const l of limitations) log(`  expected limitation (${l.showed ? 'showed' : 'did not show'}): ${l.name}`);
  log(`${name.toUpperCase()} ${passed ? 'PASS' : 'FAIL'}`);
  if (passed && ownDir && !process.env.E2E_KEEP) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  else log(`run directory kept: ${dir}`);
  console.log(`RESULT ${JSON.stringify({ name, passed, ms: Date.now() - started, checks, limitations, notes })}`);
  process.exitCode = passed ? 0 : 1;

  // Everything this run started has been stopped. Anything that still keeps
  // the process alive is a leak in the scenario or the harness: say what it
  // is, and do not let it hold the run up.
  setTimeout(() => {
    console.log(`still running 10 s after the end, held by: ${JSON.stringify(process.getActiveResourcesInfo())}`);
    process.exit(process.exitCode);
  }, 10_000).unref();
}
