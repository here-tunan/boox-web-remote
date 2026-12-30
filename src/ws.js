import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, data]);
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.closed = false;
    this._buf = Buffer.alloc(0);

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this._handleClose();
    });
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0;
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(buildFrame(0x1, Buffer.from(text, 'utf8')));
      return true;
    } catch {
      this._handleClose();
      return false;
    }
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(buildFrame(0x2, buf));
      return true;
    } catch {
      this._handleClose();
      return false;
    }
  }

  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    try {
      const payload = Buffer.allocUnsafe(2);
      payload.writeUInt16BE(code, 0);
      this.socket.end(buildFrame(0x8, payload));
    } catch {
      this.socket.destroy();
    }
    this.emit('close');
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;

    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        payloadLen = Number(this._buf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this._buf.length < offset + maskLen + payloadLen) return;

      const mask = masked ? this._buf.subarray(offset, offset + 4) : null;
      const rawPayload = this._buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
      this._buf = this._buf.subarray(offset + maskLen + payloadLen);

      let payload;
      if (masked && mask) {
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = rawPayload[i] ^ mask[i & 3];
        }
      } else {
        payload = Buffer.from(rawPayload);
      }

      if (opcode === 0x8) {
        this.close();
        return;
      } else if (opcode === 0x9) {
        if (!this.closed && !this.socket.destroyed) {
          this.socket.write(buildFrame(0xA, payload));
        }
      } else if (opcode === 0x1) {
        this.emit('message', payload.toString('utf8'), false);
      } else if (opcode === 0x2) {
        this.emit('message', payload, true);
      }
    }
  }
}

export function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ];
  socket.write(headers.join('\r\n'));

  const ws = new WebSocketConnection(socket);
  if (head && head.length > 0) {
    ws._onData(head);
  }
  return ws;
}
