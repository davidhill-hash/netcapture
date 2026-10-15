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
/** Chrome answers the last command sent, as it does: lastError is set only while the callback runs. */
const answer = (call, result, error) => {
  chrome.runtime.lastError = error ? { message: error } : undefined;
  try {
    call.done(result);
  } finally {
    chrome.runtime.lastError = undefined;
  }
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
  // The dialog is closed, and Chrome answers at last.
  let late = null;
  try {
    answer(call, { data: 'late' });
  } catch (err) {
    late = err;
  }
  check('a command not answered in time fails once its time is up', () => {
    assert.equal(error.timedOut, true);
    assert.equal(error.message, 'Page.captureScreenshot: no answer within 60 ms');
    assert.ok(waited >= 55 && waited < 1000, `gave up after ${waited} ms`);
  });
  check('and its late answer is ignored', () => assert.equal(late, null));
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
  const sent = settle(cdp.sendCommand({ tabId: 7 }, 'Network.enable'));
  answer(calls.at(-1), {});
  const { value } = await sent;
  check('sendCommand, for the commands that wait for a page however long it takes, has no time limit of its own', () => {
    assert.deepEqual(value, {});
    assert.deepEqual(calls.at(-1).params, {});
  });
}

console.log('cdp');
console.log(results.join('\n'));
