// Offscreen document, which the service worker opens for two things it cannot
// do itself.
//
// It holds a message port open. An MV3 service worker is evicted after
// roughly 30 seconds of inactivity, and a capture has idle stretches.
// Eviction loses the requests in flight at that moment. A connected port
// resets the idle timer, so the recorder stays resident for as long as this
// document exists; background.js closes it once nothing records or uploads.
//
// And it makes Save .har's file (see har-export.js): a Blob of the HAR, from
// the queue in IndexedDB, and an object URL of it that chrome.downloads can
// read, which a service worker cannot make. It answers the worker only: a
// content script can send messages to every extension page, this one
// included.

import { answerOffscreen } from './har-export.js';

let port = null;

function connect() {
  port = chrome.runtime.connect({ name: 'har-keepalive' });
  port.onDisconnect.addListener(() => {
    port = null;
    // The worker restarted or was replaced. Reconnect to keep it resident.
    setTimeout(connect, 1000);
  });
}

connect();
setInterval(() => port?.postMessage({ ping: Date.now() }), 20_000);

/** Whether a message comes from this extension's own service worker or pages, not a content script. */
const fromExtension = (sender) => sender?.id === chrome.runtime.id && !sender.tab && String(sender.url ?? '').startsWith(chrome.runtime.getURL(''));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen' || !fromExtension(sender)) return false;
  answerOffscreen(msg).then(sendResponse, (err) => sendResponse({ error: String(err?.message || err) }));
  return true;
});
