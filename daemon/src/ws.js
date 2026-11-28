import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 1024 * 1024;
const MAX_WS_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_WS_OUTBOUND_BUFFER_BYTES = 1024 * 1024;
const SLOW_CLIENT_TIMEOUT_MS = 5_000;

function socketBufferedBytes(socket) {
  const buffered = socket.writableLength ?? socket.bufferSize ?? 0;
  return Number.isFinite(buffered) && buffered > 0 ? buffered : 0;
}

function encodeCloseFrame(statusCode) {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(statusCode, 0);
  return encodeFrame(0x8, payload);
}

export function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

export function decodeFrames(buffer, maxPayloadBytes = MAX_WS_FRAME_BYTES) {
  const frames = [];
  let offset = 0;
  let oversized = false;

  while (offset + 2 <= buffer.length) {
    const byte0 = buffer[offset];
    const byte1 = buffer[offset + 1];
    const opcode = byte0 & 0x0f;
    const masked = (byte1 & 0x80) !== 0;
    let payloadLen = byte1 & 0x7f;
    let pos = offset + 2;

    if (payloadLen === 126) {
      if (pos + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }

    if (payloadLen > maxPayloadBytes) {
      oversized = true;
      break;
    }

    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + payloadLen > buffer.length) break;

    let maskKey = null;
    if (masked) {
      maskKey = buffer.subarray(pos, pos + 4);
      pos += 4;
    }

    const payload = Buffer.from(buffer.subarray(pos, pos + payloadLen));
    if (masked && maskKey) {
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] ^= maskKey[i % 4];
      }
    }

    frames.push({ opcode, payload });
    offset = pos + payloadLen;
  }

  return { frames, remaining: buffer.subarray(offset), oversized };
}

export class WebSocketHub {
  constructor({
    maxBufferedBytes = MAX_WS_OUTBOUND_BUFFER_BYTES,
    slowClientTimeoutMs = SLOW_CLIENT_TIMEOUT_MS,
  } = {}) {
    if (!Number.isSafeInteger(maxBufferedBytes) || maxBufferedBytes <= 0) {
      throw new RangeError('maxBufferedBytes must be a positive safe integer');
    }
    if (!Number.isFinite(slowClientTimeoutMs) || slowClientTimeoutMs < 0) {
      throw new RangeError('slowClientTimeoutMs must be a non-negative finite number');
    }
    this.maxBufferedBytes = maxBufferedBytes;
    this.slowClientTimeoutMs = slowClientTimeoutMs;
    this.clients = new Set();
  }

  handleUpgrade(req, socket, onMessage = null) {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return null;
    }

    const accept = crypto
      .createHash('sha1')
      .update(`${key}${WS_GUID}`)
      .digest('base64');

    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));

    let closed = false;
    let slowClientTimer = null;
    let rxBuffer = Buffer.alloc(0);

    const clearSlowClientTimer = () => {
      if (slowClientTimer !== null) {
        clearTimeout(slowClientTimer);
        slowClientTimer = null;
      }
    };

    const cleanup = () => {
      closed = true;
      clearSlowClientTimer();
      this.clients.delete(client);
      socket.removeListener('drain', clearSlowClientTimer);
      rxBuffer = Buffer.alloc(0);
    };

    const closeClient = (statusCode = 1000) => {
      if (closed) return;
      cleanup();

      if (!socket.destroyed) {
        const frame = encodeCloseFrame(statusCode);
        try {
          // Never add a close frame to an already exhausted queue.
          if (!socket.writableEnded && socketBufferedBytes(socket) + frame.length <= this.maxBufferedBytes) {
            socket.write(frame);
          }
        } catch {
          // Best effort: the socket may have failed before the close frame flushed.
        }
        socket.destroy();
      }
    };

    const writeFrame = (opcode, payload) => {
      if (closed || socket.destroyed || socket.writableEnded || socket.writableFinished) return false;

      const frame = encodeFrame(opcode, payload);
      const bufferedBytes = socketBufferedBytes(socket);
      if (frame.length > this.maxBufferedBytes) {
        closeClient(1009);
        return false;
      }
      if (bufferedBytes + frame.length > this.maxBufferedBytes) {
        closeClient(1013);
        return false;
      }

      try {
        const canContinue = socket.write(frame);
        if (!canContinue && slowClientTimer === null) {
          slowClientTimer = setTimeout(() => {
            slowClientTimer = null;
            if (!closed && !socket.destroyed && socketBufferedBytes(socket) > 0) {
              closeClient(1013);
            }
          }, this.slowClientTimeoutMs);
        }
        return true;
      } catch {
        closeClient(1011);
        return false;
      }
    };

    const client = {
      socket,
      // Set by the server from ?sessionId=. A null session receives every
      // event; a specific session receives only its own events.
      sessionId: null,
      send: (obj) => {
        if (closed || socket.destroyed || socket.writableEnded || socket.writableFinished) return false;
        const data = Buffer.from(JSON.stringify(obj), 'utf8');
        return writeFrame(0x1, data);
      },
      close: () => closeClient(),
    };

    socket.on('data', (chunk) => {
      if (closed || socket.destroyed) return;
      rxBuffer = Buffer.concat([rxBuffer, chunk]);
      if (rxBuffer.length > MAX_WS_BUFFER_BYTES) {
        closeClient(1009);
        return;
      }
      const { frames, remaining, oversized } = decodeFrames(rxBuffer);
      if (oversized) {
        closeClient(1002);
        return;
      }
      rxBuffer = remaining;

      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          closeClient();
          return;
        }
        if (frame.opcode === 0x9) {
          writeFrame(0xA, frame.payload);
          continue;
        }
        if (frame.opcode === 0x1 && onMessage) {
          try {
            const parsed = JSON.parse(frame.payload.toString('utf8'));
            onMessage(parsed, client);
          } catch {
            // Ignore malformed client JSON
          }
        }
      }
    });

    socket.on('drain', clearSlowClientTimer);
    socket.on('close', cleanup);
    socket.on('error', () => {
      cleanup();
      if (!socket.destroyed) socket.destroy();
    });
    this.clients.add(client);

    return client;
  }

  broadcast(type, payload) {
    const msg = { type, payload, ts: Date.now() };
    const eventSessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : null;
    for (const client of this.clients) {
      if (client.sessionId && eventSessionId && client.sessionId !== eventSessionId) continue;
      try {
        client.send(msg);
      } catch {
        try {
          client.close();
        } catch {
          // Best effort for an already-failed socket; evict it regardless.
        }
        this.clients.delete(client);
      }
    }
  }

  closeAll() {
    for (const client of this.clients) {
      try {
        client.close();
      } catch {
        this.clients.delete(client);
        try {
          client.socket?.destroy();
        } catch {
          // Best effort for an already-destroyed socket.
        }
      }
    }
    this.clients.clear();
  }
}
