// A minimal WebSocket server (RFC 6455) for the fixture site, on node:http's
// 'upgrade' event and nothing else.
//
// It does what the fixtures need and no more: the opening handshake, text and
// binary messages in either direction (fragmented messages from the client
// are reassembled), ping and pong, and the closing handshake. It offers no
// extensions, so Chrome never compresses frames, and it does not negotiate a
// subprotocol.
//
// Anything the fixtures do not need is answered by closing the connection
// with the status code RFC 6455 gives for it (1002 for a protocol error, 1009
// for a message over MAX_MESSAGE_BYTES).

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
/** How long a close frame waits for the peer's before the socket is destroyed. */
const CLOSE_TIMEOUT_MS = 2000;

const OP = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };

/**
 * Answer an HTTP upgrade request with the opening handshake. Resolves to a
 * WebSocketConnection, or to null after answering 400 when the request is not
 * a version 13 WebSocket handshake.
 */
export function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (req.method !== 'GET' || upgrade !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    return null;
  }
  const accept = createHash('sha1')
    .update(key + GUID)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' + 'Upgrade: websocket\r\n' + 'Connection: Upgrade\r\n' + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.setNoDelay(true);
  return new WebSocketConnection(socket, head);
}

/**
 * One server-side connection.
 *
 * Events: 'message' (data, isBinary), with data a string for a text message
 * and a Buffer for a binary one; 'close' (code, reason), once, when the TCP
 * connection has gone, with the code and reason of the close frame received
 * (1005 when it carried none, 1006 when there was none).
 */
export class WebSocketConnection extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragments = null; // { opcode, parts, bytes } while a fragmented message arrives
    this.closeSent = false;
    this.closeReceived = null; // { code, reason }
    this.closed = false;
    this.closeTimer = null;
    socket.on('data', (chunk) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.parse();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(this.closeTimer);
      if (this.closed) return;
      this.closed = true;
      const { code, reason } = this.closeReceived ?? { code: 1006, reason: '' };
      this.emit('close', code, reason);
    });
    if (this.buffer.length) queueMicrotask(() => this.parse());
  }

  get open() {
    return !this.closeSent && !this.closed;
  }

  /** Send a text message (string) or a binary one (Buffer or Uint8Array). */
  send(data) {
    if (!this.open) return false;
    const binary = typeof data !== 'string';
    this.writeFrame(binary ? OP.binary : OP.text, binary ? Buffer.from(data) : Buffer.from(data, 'utf8'));
    return true;
  }

  /** Start the closing handshake; the socket ends once the peer answers. */
  close(code = 1000, reason = '') {
    if (this.closeSent || this.closed) return;
    this.closeSent = true;
    const text = Buffer.from(String(reason), 'utf8').subarray(0, 123);
    const payload = Buffer.alloc(2 + text.length);
    payload.writeUInt16BE(code, 0);
    text.copy(payload, 2);
    this.writeFrame(OP.close, payload);
    if (this.closeReceived) this.socket.end();
    else this.closeTimer = setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS);
  }

  /** Drop the TCP connection without a closing handshake. */
  terminate() {
    this.socket.destroy();
  }

  writeFrame(opcode, payload) {
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length < 0x10000) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    // Server frames are never masked (RFC 6455 section 5.1).
    this.socket.write(Buffer.concat([header, payload]));
  }

  fail(code, reason) {
    this.close(code, reason);
    this.buffer = Buffer.alloc(0);
  }

  parse() {
    for (;;) {
      if (this.closed || this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) return this.fail(1009, 'message too big');
        length = Number(big);
        offset = 10;
      }
      // Every frame from a client is masked (section 5.1); the reserved bits
      // stay zero because no extension was agreed.
      if (!masked || b0 & 0x70) return this.fail(1002, 'protocol error');
      if (this.buffer.length < offset + 4 + length) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buffer = this.buffer.subarray(offset + 4 + length);
      this.handleFrame(fin, opcode, payload);
    }
  }

  handleFrame(fin, opcode, payload) {
    if (opcode >= 0x8) {
      // Control frames are never fragmented and carry at most 125 bytes.
      if (!fin || payload.length > 125) return this.fail(1002, 'bad control frame');
      if (opcode === OP.close) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.closeReceived = { code, reason };
        if (this.closeSent) this.socket.end();
        else {
          // Echo the status code back, as the closing handshake asks.
          this.close(code === 1005 ? 1000 : code, reason);
        }
        return;
      }
      if (opcode === OP.ping) return this.writeFrame(OP.pong, payload);
      if (opcode === OP.pong) return;
      return this.fail(1002, 'unknown control opcode');
    }
    if (opcode === OP.continuation) {
      if (!this.fragments) return this.fail(1002, 'unexpected continuation');
      this.fragments.parts.push(payload);
      this.fragments.bytes += payload.length;
    } else if (opcode === OP.text || opcode === OP.binary) {
      if (this.fragments) return this.fail(1002, 'new message inside a fragmented one');
      this.fragments = { opcode, parts: [payload], bytes: payload.length };
    } else {
      return this.fail(1002, 'unknown opcode');
    }
    if (this.fragments.bytes > MAX_MESSAGE_BYTES) return this.fail(1009, 'message too big');
    if (!fin) return;
    const { opcode: kind, parts } = this.fragments;
    this.fragments = null;
    const data = Buffer.concat(parts);
    if (this.closeSent) return; // messages after our close frame are discarded
    if (kind === OP.text) this.emit('message', data.toString('utf8'), false);
    else this.emit('message', data, true);
  }
}
