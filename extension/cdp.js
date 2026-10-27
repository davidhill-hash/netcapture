// chrome.debugger, as promises: attaching to a tab, detaching it, and sending
// DevTools protocol commands to it, with or without a time limit.

/** The DevTools protocol version chrome.debugger.attach asks for. */
const ATTACH_VERSION = '1.3';

/** How long sendCommandWithin() waits for an answer unless its caller says otherwise. */
export const COMMAND_TIMEOUT_MS = 10_000;

/**
 * Send a command and wait for its answer, however long the page takes.
 *
 * Chrome answers no command on a tab whose page shows a dialog, such as
 * alert(), or is stuck in a script, until it is free. Only the commands whose
 * late answer is still wanted, and that nothing waits for, use this: setting
 * a target up, which records the tab once its dialog is closed; reading a
 * request's body, which keeps a body that arrives late; and asking a frame's
 * or a worker's session what it is when the capture did not see it attach,
 * as after a service worker restart, whose late answer still names the
 * requests made meanwhile (see Capture.sessionTarget in capture.js). Start
 * waits at most five seconds for the first, and Stop detaches the tabs,
 * failing whatever is still waiting. Every other command goes through
 * sendCommandWithin().
 */
export function sendCommand(target, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(target, method, params || {}, (result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(result);
    });
  });
}

/**
 * sendCommand(), given up after `ms` milliseconds.
 *
 * For a command whose caller cannot go on without its answer, sent while
 * recording, outside the bounded waits of Start and Stop: without a limit, a
 * page showing a dialog would hold the caller, and whatever waits behind it,
 * for as long as the dialog stays open. A command given up on is not
 * withdrawn: Chrome still carries it out once the page answers, and the late
 * answer changes nothing, since the promise has already failed. The error
 * has `timedOut` set.
 *
 * The page recorder waits for it when it asks a tab which frame is its top
 * one (see page.js), as for a tab open before Start. Letting go of a frame or
 * worker of the netcapture server (see background.js) does not await the
 * answer, so the limit there only lets the command be forgotten.
 */
export function sendCommandWithin(target, method, params, ms = COMMAND_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`${method}: no answer within ${ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`}`);
      err.timedOut = true;
      reject(err);
    }, ms);
    chrome.debugger.sendCommand(target, method, params || {}, (result) => {
      // Read first, late answer or not, so that Chrome does not report an
      // error it carries as unchecked.
      const err = chrome.runtime.lastError;
      clearTimeout(timer);
      if (err) reject(new Error(err.message));
      else resolve(result);
    });
  });
}

export function attachDebugger(target) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach(target, ATTACH_VERSION, () => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve();
    });
  });
}

/** Detach a tab. Resolves to Chrome's reason when it would not, such as "not attached", or null. */
export function detachTab(tabId) {
  return new Promise((resolve) =>
    chrome.debugger.detach({ tabId }, () => resolve(chrome.runtime.lastError?.message ?? null)),
  );
}
