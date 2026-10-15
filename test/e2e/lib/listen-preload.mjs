// Preloaded into a server the harness starts (node --import), for two
// reasons. The reference server, in this release and in 1.0.0, calls
// listen(port) with no host, which binds every interface; here that becomes
// 127.0.0.1, so a test server is never reachable from the network. And the
// harness starts it on port 0 and learns the port it got from this
// preload, sent over the IPC channel, so no port is ever guessed or raced for.
//
// Only a listen() that names no host is changed; an explicit host is kept.

import net from 'node:net';

const original = net.Server.prototype.listen;
let reported = false;

function report(server) {
  server.once('listening', () => {
    if (reported || !process.send) return;
    reported = true;
    const { port } = server.address();
    process.send({ listening: port }, () => process.disconnect());
  });
}

net.Server.prototype.listen = function listen(...args) {
  const [first, second] = args;
  // listen(port[, backlog][, callback]) with a numeric or numeric-string port.
  const isPort = typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first));
  if (isPort && typeof second !== 'string') {
    report(this);
    const callback = args.find((a) => typeof a === 'function');
    return original.call(this, { port: Number(first), host: '127.0.0.1' }, callback);
  }
  // listen({ port }) without a host.
  if (first && typeof first === 'object' && !(first instanceof net.Server) && 'port' in first && !first.host && !first.path) {
    report(this);
    return original.call(this, { ...first, host: '127.0.0.1' }, ...args.slice(1));
  }
  return original.apply(this, args);
};
