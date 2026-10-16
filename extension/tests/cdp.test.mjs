// The chrome.debugger wrappers in cdp.js, against a stand-in that answers a
// command when the test says so, or never.
//
//   node extension/tests/cdp.test.mjs

import assert from 'node:assert/strict';

const calls = []; // { target, method, params, done }
globalThis.chrome = {
  runtime: { lastError: undefined },
  debugger: {
    sendCommand: (target, method, params, done) => void calls.push({ target, method, params, done }),
  },
};
/**
 * Chrome answers a command, as it does: lastError is set only while the
 * callback runs. Resolves to whether the callback read it, as Chrome reports
 * an error that is not read ("Unchecked runtime.lastError").
 */
const answer = (call, result, error) => {
  let read = false;
  Object.defineProperty(chrome.runtime, 'lastError', {
    configurable: true,
    get: () => {
      read = true;
      return error ? { message: error } : undefined;
    },
  });
  try {
    call.done(result);
  } finally {
    Object.defineProperty(chrome.runtime, 'lastError', { configurable: true, writable: true, value: undefined });
  }
  return read;
};

const cdp = await import('../cdp.js');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the commands, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the commands before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};
const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

{
  const sent = settle(cdp.sendCommandWithin({ tabId: 7 }, 'Page.reload', { ignoreCache: true }, 50));
  answer(calls.at(-1), { ok: 1 });
  const { value } = await sent;
  check('a command answered in time resolves to its result', () => {
    assert.deepEqual(value, { ok: 1 });
    assert.deepEqual(calls.at(-1).params, { ignoreCache: true });
  });
}

{
  const sent = settle(cdp.sendCommandWithin({ tabId: 7 }, 'Page.reload', undefined, 50));
  answer(calls.at(-1), undefined, 'Debugger is not attached to the tab with id: 7.');
  const { error } = await sent;
  check("a command Chrome refuses fails with Chrome's message", () => {
    assert.equal(error.message, 'Debugger is not attached to the tab with id: 7.');
    assert.equal(error.timedOut, undefined);
    assert.deepEqual(calls.at(-1).params, {});
  });
}

{
  // A page that shows a dialog: Chrome answers nothing on it until it is closed.
  const started = Date.now();
  const sent = settle(cdp.sendCommandWithin({ tabId: 9, sessionId: 'S1' }, 'Page.captureScreenshot', {}, 60));
  const call = calls.at(-1);
  const { error } = await sent;
  const waited = Date.now() - started;
  // The dialog is closed, and the page has navigated meanwhile: Chrome
  // answers at last, with an error.
  const read = answer(call, undefined, 'Inspected target navigated or closed');
  check('a command not answered in time fails once its time is up', () => {
    assert.equal(error.timedOut, true);
    assert.equal(error.message, 'Page.captureScreenshot: no answer within 60 ms');
    assert.ok(waited >= 55 && waited < 1000, `gave up after ${waited} ms`);
  });
  check("and its late answer's error is still read, so Chrome does not report it as unchecked", () =>
    assert.equal(read, true));
}

{
  const started = Date.now();
  const sent = settle(cdp.sendCommandWithin({ tabId: 9 }, 'Network.enable', {}, 2_500));
  const { error } = await sent;
  check('a time limit in seconds is named in seconds', () => {
    assert.equal(error.message, 'Network.enable: no answer within 3 s');
    assert.ok(Date.now() - started >= 2_400);
  });
}

check('the time limit is ten seconds unless the caller says otherwise', () => assert.equal(cdp.COMMAND_TIMEOUT_MS, 10_000));

{
  // A page showing a dialog for longer than any time limit: every timer
  // sendCommand sets, if any, runs out before Chrome answers.
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    timers.push({ fn, ms, args });
    return realSetTimeout(() => {}, 0);
  };
  let sent;
  try {
    sent = settle(cdp.sendCommand({ tabId: 7 }, 'Network.enable'));
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  for (const timer of timers) timer.fn(...timer.args);
  const before = await Promise.race([sent, new Promise((resolve) => setTimeout(() => resolve('pending'), 20))]);
  answer(calls.at(-1), {});
  const { value } = await sent;
  check('sendCommand, for the commands that wait for a page however long it takes, has no time limit of its own', () => {
    assert.equal(before, 'pending');
    assert.deepEqual(value, {});
    assert.deepEqual(calls.at(-1).params, {});
  });
}

console.log('cdp');
console.log(results.join('\n'));
