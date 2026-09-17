// Offscreen document that exists only to hold a message port open.
//
// An MV3 service worker is evicted after roughly 30 seconds of inactivity, and
// a capture has idle stretches. Eviction loses the requests in flight at that
// moment. A connected port resets the idle timer, so the recorder stays
// resident for as long as this document exists; background.js closes it on stop.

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
