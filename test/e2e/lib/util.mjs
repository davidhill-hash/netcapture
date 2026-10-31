// Small async helpers shared by the harness and the scenarios.

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Race `promise` against a timer that is cleared when the race is over, so a
 * finished race does not keep the process alive for the rest of the timer.
 * On timeout, rejects with `message`, or resolves to `fallback` when given.
 */
export function withTimeout(promise, ms, { message = `timed out after ${ms} ms`, fallback } = {}) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => (fallback !== undefined ? resolve(fallback) : reject(new Error(message))), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Poll `fn` until it returns a truthy value, and resolve to that value. For
 * state that has no event to await from outside the browser: the extension's
 * counters, its IndexedDB queue, what chrome.debugger reports, a server's
 * index. A thrown error counts as "not yet", unless stopOn(error) is true.
 */
export async function waitFor(fn, { timeout = 15_000, interval = 50, what = 'condition', stopOn = null } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      // An attempt that never settles (a call into a browser that does not
      // answer) must not outlast the deadline by much either; the last one
      // gets a second or two, so that its answer is what the error reports.
      last = await withTimeout(Promise.resolve().then(fn), Math.max(2000, deadline - Date.now()), {
        message: 'an attempt did not settle',
      });
      if (last) return last;
    } catch (err) {
      if (stopOn?.(err)) throw err;
      last = err;
    }
    if (Date.now() > deadline) {
      const detail = last instanceof Error ? last.message : JSON.stringify(last)?.slice(0, 300);
      throw new Error(`timed out after ${timeout} ms waiting for ${what} (last: ${detail})`);
    }
    await sleep(interval);
  }
}

/**
 * Wait out a window in which something must NOT happen: a tab must not be
 * attached again after Stop, a late response must not be recorded. An
 * absence has no event to await, so this is the one place a scenario waits
 * for a fixed time, and each call says what it gives time for. Never use it
 * to wait for something to happen; await that event, or waitFor() the state
 * it changes.
 */
export function observationWindow(ms) {
  return sleep(ms);
}

/** A promise with its resolve and reject exposed. */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** JSON with object keys sorted, for comparing objects whose key order differs (chrome.storage reorders them). */
export function canonical(value) {
  return JSON.stringify(value, (key, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v,
  );
}

/** A URL without its scheme and host, for compact log lines. */
export const short = (url) =>
  String(url)
    .replace(/^(https?|wss?):\/\/[^/]+/, '')
    .slice(0, 80);

/**
 * A snapshot document's markup without what names a URL, where a port, a
 * digest or the run's token can hold any digits: its nc-snapshot meta and
 * title, every attribute that holds a URL (href, src, srcset, action,
 * formaction, and the snapshot's data-nc-href, -action, -formaction,
 * -srcset, -frame-url and -from) and every url() in CSS, in a style
 * attribute too. What is left is where the page's values and text are
 * written: what a check that a credential is not there searches.
 */
export const withoutUrls = (html) =>
  String(html ?? '').replace(
    /<meta name="nc-snapshot"[^>]*>|<title>[^<]*<\/title>|\s(?:href|src|srcset|action|formaction|data-nc-(?:href|action|formaction|srcset|frame-url|from))="[^"]*"|url\((?:"[^"]*"|&quot;.*?&quot;)\)/gi,
    '',
  );

/** A token unique to this run, for finding one request among many: `${prefix}-<base36>`. */
let tokenSeq = 0;
export const token = (prefix) => `${prefix}-${Date.now().toString(36)}${(++tokenSeq).toString(36)}`;

/**
 * The page window each browser opened last through openPage(): the page under
 * test, over whose tab the harness opens the toolbar popup (see
 * Extension#openPopup) and whose tab Start therefore records.
 */
export const lastOpenedPage = new WeakMap();
