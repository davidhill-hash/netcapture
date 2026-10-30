// Launching Chrome for a scenario: always headless, always a new profile the
// harness made, with an unpacked extension installed over the DevTools
// protocol and the fixture site's hostnames resolving to 127.0.0.1.

import { createWriteStream } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { HOST_RESOLVER_RULES } from '../../site/server.mjs';
import { Extension } from './extension.mjs';
import { EXTENSION, chromePath, isHarnessProfile, killPid, newProfileDir, own, portClosed, runDir } from './processes.mjs';
import { lastOpenedPage, waitFor, withTimeout } from './util.mjs';

let launches = 0;

/**
 * Launch Chrome headless (the new headless mode, which needs no display) on a
 * profile the harness made, and install an unpacked extension.
 *
 * extension: the directory to install, extension/ by default, or null for
 * none. Chrome ignores --load-extension from 137 on, so the extension goes in
 * through Extensions.loadUnpacked, which needs the pipe transport and
 * --enable-unsafe-extension-debugging. puppeteer's own `enableExtensions:
 * [path]` does not wait for the install, so it is done here.
 *
 * profileDir: from newProfileDir(). Omitted, a new one is made and removed
 * again by close(). With keepProfile, close() leaves it, and launching again
 * on it is a browser restart (cleanup() removes it at the end of the run).
 *
 * args are added to the command line; the harness owns --headless,
 * --user-data-dir and how extensions are loaded. Every launch gets
 * --host-resolver-rules for the fixture site. Chrome's own output goes to
 * chrome-<n>.log in the run directory, and the extension's service worker
 * console to worker-<n>.log.
 *
 * Resolves to { browser, pid, profileDir, extensionId, ext, logFile, close }.
 */
export async function launchChrome({ extension = EXTENSION, profileDir = null, keepProfile = false, args = [], protocolTimeout = 60_000 } = {}) {
  if (args.some((a) => /^--(headless|user-data-dir|load-extension|disable-extensions)/.test(a))) {
    throw new Error('launchChrome controls --headless, --user-data-dir and extension loading itself');
  }
  const made = !profileDir;
  const dir = profileDir ? resolve(profileDir) : await newProfileDir();
  if (!isHarnessProfile(dir)) throw new Error(`launchChrome uses only profiles from newProfileDir(), not ${dir}`);

  const browser = await puppeteer.launch({
    executablePath: chromePath(),
    headless: true,
    pipe: true,
    enableExtensions: true,
    userDataDir: dir,
    args: ['--enable-unsafe-extension-debugging', '--no-default-browser-check', `--host-resolver-rules=${HOST_RESOLVER_RULES}`, ...args],
    defaultViewport: { width: 1280, height: 800 },
    // The harness stops its own processes on these signals (processes.mjs).
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    protocolTimeout,
  });
  const proc = browser.process();
  const pid = proc?.pid ?? null;
  // Numbered here, for the worker's log too: another launch may start meanwhile.
  const n = ++launches;
  const logFile = join(await runDir(), `chrome-${n}.log`);
  const log = createWriteStream(logFile, { flags: 'a' });
  proc?.stdout?.pipe(log, { end: false });
  proc?.stderr?.pipe(log, { end: false });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    disown();
    await withTimeout(
      browser.close().catch(() => {}),
      10_000,
      { fallback: null },
    );
    await killPid(pid);
    // Chrome's output pipes can stay open after it has gone, held by a
    // process it started; they must not keep this process alive.
    for (const stream of proc?.stdio ?? []) stream?.destroy?.();
    log.end();
    ext?.logFile?.end();
    if (made && !keepProfile) {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    }
  };
  const disown = own(pid, close);

  let extensionId = null;
  let ext = null;
  try {
    if (extension) {
      extensionId = await browser.installExtension(resolve(extension));
      ext = await Extension.attach(browser, extensionId);
      // The worker's console, beside Chrome's own output: kept with a failed run.
      ext.logTo(createWriteStream(join(await runDir(), `worker-${n}.log`), { flags: 'a' }));
    }
  } catch (err) {
    await close();
    throw err;
  }
  return { browser, pid, profileDir: dir, extensionId, ext, logFile, close };
}

/**
 * Open `url` in a new page, by default in a window of its own, so that it
 * stays its window's visible tab whatever is opened later: a hidden tab gets
 * no rendering frames, and puppeteer's click and waitForFunction's default
 * polling then hang. With window: false it is a tab in the current window.
 */
export async function openPage(browser, url, { window = true, width = 1280, height = 800 } = {}) {
  const page = window ? await browser.newPage({ type: 'window', windowBounds: { width, height } }) : await browser.newPage();
  if (window) lastOpenedPage.set(browser, page);
  if (url) await page.goto(url);
  return page;
}

/** Wait for a page's script to finish: the fixture pages set the title to 'done' or 'error: ...'. */
export async function pageDone(page, { timeout = 15_000 } = {}) {
  await page.waitForFunction(() => document.title === 'done' || document.title.startsWith('error'), { polling: 50, timeout });
  const title = await page.title();
  if (title !== 'done') throw new Error(`${page.url()}: ${title}`);
  return title;
}

/**
 * Where the extension's IndexedDB is in `profileDir`, which has the backend
 * in its name: { names, sqlite }. A directory of SQLite databases is named
 * for the origin alone, and LevelDB's ends in .leveldb. `sqlite` is true only
 * when there is such a directory and it is not LevelDB's: a scenario that
 * asked for that backend has to know it got it, for Chrome ignores a feature
 * it does not know.
 */
export async function extensionIndexedDb(profileDir, extensionId) {
  const names = await readdir(join(profileDir, 'Default', 'IndexedDB')).catch(() => []);
  const ours = names.filter((name) => name.startsWith(`chrome-extension_${extensionId}_`));
  return { names: ours, sqlite: ours.length > 0 && !ours.some((name) => name.endsWith('.leveldb')) };
}

/**
 * The port of Chrome's remote-debugging server, for a browser launched with
 * --remote-debugging-port=0: Chrome writes it to DevToolsActivePort in the
 * profile directory.
 */
export async function remoteDebuggingPort(profileDir) {
  const text = await waitFor(() => readFile(join(profileDir, 'DevToolsActivePort'), 'utf8').catch(() => null), {
    timeout: 10_000,
    what: 'DevToolsActivePort',
  });
  return Number(text.split('\n')[0]);
}

/**
 * Whether `port` accepts connections on loopback only: refused on every other
 * IPv4 address of this machine. Resolves to { ok, tried }.
 */
export async function loopbackOnly(port) {
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a.address);
  const open = [];
  for (const address of addresses) if (!(await portClosed(port, address))) open.push(address);
  return { ok: open.length === 0, tried: addresses, open };
}
