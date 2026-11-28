import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketHub, decodeFrames, encodeFrame } from '../src/ws.js';

class FakeSocket extends EventEmitter {
  constructor({ backpressured = true } = {}) {
    super();
    this.backpressured = backpressured;
    this.writableHighWaterMark = backpressured ? 1 : Number.MAX_SAFE_INTEGER;
    this.writableLength = 0;
    this.maxWritableLength = 0;
    this.writableNeedDrain = false;
    this.writableEnded = false;
    this.writableFinished = false;
    this.destroyed = false;
    this.writes = [];
  }

  write(data) {
    if (this.destroyed || this.writableEnded) return false;
    this.writes.push(data);
    // The upgrade response is treated as already flushed by this fake.
    if (typeof data !== 'string') {
      this.writableLength += data.length;
      this.maxWritableLength = Math.max(this.maxWritableLength, this.writableLength);
    }
    const canContinue = !this.backpressured && this.writableLength < this.writableHighWaterMark;
    this.writableNeedDrain = !canContinue;
    return canContinue;
  }

  flush() {
    this.writableLength = 0;
    this.writableNeedDrain = false;
    this.emit('drain');
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

function encodeMaskedFrame(opcode, payload) {
  const frame = encodeFrame(opcode, payload);
  const headerLength = payload.length < 126 ? 2 : payload.length < 65536 ? 4 : 10;
  const header = Buffer.from(frame.subarray(0, headerLength));
  header[1] |= 0x80;
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const maskedPayload = Buffer.from(payload);
  for (let i = 0; i < maskedPayload.length; i += 1) {
    maskedPayload[i] ^= mask[i % 4];
  }
  return Buffer.concat([header, mask, maskedPayload]);
}

function upgrade(hub, socket, onMessage) {
  return hub.handleUpgrade({
    headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
  }, socket, onMessage);
}

function sentFrames(socket) {
  const writes = socket.writes.filter((data) => Buffer.isBuffer(data));
  return decodeFrames(Buffer.concat(writes));
}

function fakeClient(sessionId = null) {
  return {
    sessionId,
    sent: [],
    send(msg) {
      this.sent.push(msg);
    },
  };
}

test('decodeFrames rejects oversized frames without allocating them', () => {
  const frame = encodeFrame(0x1, Buffer.alloc(32));
  const result = decodeFrames(frame, 16);
  assert.equal(result.oversized, true);
  assert.equal(result.frames.length, 0);
});

test('decodeFrames accepts frames within the configured limit', () => {
  const frame = encodeFrame(0x1, Buffer.from('hello'));
  const result = decodeFrames(frame, 16);
  assert.equal(result.oversized, false);
  assert.equal(result.frames.length, 1);
  assert.equal(result.frames[0].payload.toString(), 'hello');
  assert.equal(result.remaining.length, 0);
});

test('broadcast only sends session events to matching subscribers', () => {
  const hub = new WebSocketHub();
  const first = fakeClient('first');
  const second = fakeClient('second');
  hub.clients.add(first);
  hub.clients.add(second);

  hub.broadcast('exec:start', { sessionId: 'first', runId: 'r1' });
  assert.equal(first.sent.length, 1);
  assert.equal(second.sent.length, 0);

  hub.broadcast('exec:end', { sessionId: 'second', runId: 'r2' });
  assert.equal(first.sent.length, 1);
  assert.equal(second.sent.length, 1);
  assert.equal(second.sent[0].type, 'exec:end');
});

test('clients without a session subscription still receive all events', () => {
  const hub = new WebSocketHub();
  const all = fakeClient(null);
  const scoped = fakeClient('scoped');
  hub.clients.add(all);
  hub.clients.add(scoped);

  hub.broadcast('exec:start', { sessionId: 'other', runId: 'r3' });
  assert.equal(all.sent.length, 1);
  assert.equal(scoped.sent.length, 0);

  hub.broadcast('ping', {});
  assert.equal(all.sent.length, 2);
  assert.equal(scoped.sent.length, 1);
});

test('slow clients cannot grow the outbound buffer beyond the configured bound', () => {
  const maxBufferedBytes = 256;
  const hub = new WebSocketHub({ maxBufferedBytes, slowClientTimeoutMs: 1_000 });
  const socket = new FakeSocket({ backpressured: false });
  const slow = upgrade(hub, socket);
  slow.sessionId = 'slow-session';
  const otherSession = fakeClient('other-session');
  hub.clients.add(otherSession);

  let broadcasts = 0;
  for (let i = 0; i < 100 && !socket.destroyed; i += 1) {
    hub.broadcast('exec:output', {
      sessionId: 'slow-session',
      text: 'x'.repeat(128),
    });
    broadcasts += 1;
  }

  assert.ok(broadcasts < 100, 'the slow client should be disconnected instead of queueing every event');
  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.has(slow), false);
  assert.ok(socket.maxWritableLength > 0);
  assert.ok(socket.maxWritableLength <= maxBufferedBytes);
  assert.equal(otherSession.sent.length, 0, 'broadcasts must remain session-filtered');
  assert.equal(hub.clients.has(otherSession), true);
});

test('a client is disconnected when socket backpressure persists', { timeout: 1_000 }, async () => {
  const hub = new WebSocketHub({ maxBufferedBytes: 1_024, slowClientTimeoutMs: 0 });
  const socket = new FakeSocket();
  const client = upgrade(hub, socket);
  const closed = once(socket, 'close');

  assert.equal(client.send({ type: 'ping', payload: {} }), true);
  assert.equal(socket.destroyed, false);
  assert.equal(socket.writableNeedDrain, true);

  await closed;

  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.size, 0);
  const frames = sentFrames(socket);
  assert.equal(frames.frames.length, 2);
  assert.equal(frames.frames[1].opcode, 0x8);
  assert.equal(frames.frames[1].payload.readUInt16BE(0), 1013);
});

test('draining a backpressured socket cancels the slow-client disconnect', async () => {
  const hub = new WebSocketHub({ maxBufferedBytes: 1_024, slowClientTimeoutMs: 0 });
  const socket = new FakeSocket();
  const client = upgrade(hub, socket);

  assert.equal(client.send({ type: 'ping', payload: {} }), true);
  socket.flush();
  await delay(20);

  assert.equal(socket.destroyed, false);
  assert.equal(hub.clients.has(client), true);
  client.close();
  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.size, 0);
});

test('ping replies cannot bypass the outbound byte bound', () => {
  const hub = new WebSocketHub({ maxBufferedBytes: 16, slowClientTimeoutMs: 1_000 });
  const socket = new FakeSocket({ backpressured: false });
  const client = upgrade(hub, socket);

  socket.emit('data', encodeFrame(0x9, Buffer.alloc(32)));

  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.has(client), false);
  const frames = sentFrames(socket);
  assert.equal(frames.frames.length, 1);
  assert.equal(frames.frames[0].opcode, 0x8);
  assert.equal(frames.frames[0].payload.readUInt16BE(0), 1009);
});

test('socket errors remove the client and destroy the socket', () => {
  const hub = new WebSocketHub();
  const socket = new FakeSocket();
  const client = upgrade(hub, socket);

  socket.emit('error', new Error('socket failed'));

  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.has(client), false);
});

test('WebSocketHub validates its backpressure limits', () => {
  for (const maxBufferedBytes of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => new WebSocketHub({ maxBufferedBytes }), RangeError);
  }
  for (const slowClientTimeoutMs of [-1, NaN, Infinity]) {
    assert.throws(() => new WebSocketHub({ slowClientTimeoutMs }), RangeError);
  }
});

test('upgrade writes the RFC handshake and rejects a missing WebSocket key', () => {
  const hub = new WebSocketHub();
  const accepted = new FakeSocket({ backpressured: false });
  const client = upgrade(hub, accepted);

  assert.ok(client);
  assert.equal(hub.clients.has(client), true);
  assert.equal(accepted.writes[0], [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
    '',
    '',
  ].join('\r\n'));
  client.close();

  const rejected = new FakeSocket();
  assert.equal(hub.handleUpgrade({ headers: {} }, rejected), null);
  assert.equal(rejected.writes[0], 'HTTP/1.1 400 Bad Request\r\n\r\n');
  assert.equal(rejected.destroyed, true);
  assert.equal(hub.clients.size, 0);
});

test('decodeFrames preserves a masked extended-length frame at every split point', () => {
  const payload = Buffer.alloc(126, 0xa5);
  const frame = encodeMaskedFrame(0x1, payload);

  for (let split = 0; split < frame.length; split += 1) {
    const partial = decodeFrames(frame.subarray(0, split));
    assert.equal(partial.frames.length, 0, `split ${split}`);
    assert.equal(partial.oversized, false, `split ${split}`);
    assert.deepEqual(partial.remaining, frame.subarray(0, split), `split ${split}`);

    const complete = decodeFrames(Buffer.concat([partial.remaining, frame.subarray(split)]));
    assert.equal(complete.frames.length, 1, `split ${split}`);
    assert.equal(complete.frames[0].opcode, 0x1);
    assert.deepEqual(complete.frames[0].payload, payload, `split ${split}`);
    assert.equal(complete.remaining.length, 0, `split ${split}`);
  }
});

test('decodeFrames handles coalesced frames and retains an incomplete tail', () => {
  const first = encodeFrame(0x1, Buffer.from('one'));
  const second = encodeFrame(0x2, Buffer.from([0, 255]));
  const third = encodeMaskedFrame(0x9, Buffer.from('probe'));
  const result = decodeFrames(Buffer.concat([first, second, third.subarray(0, 5)]));

  assert.deepEqual(result.frames.map((frame) => frame.opcode), [0x1, 0x2]);
  assert.equal(result.frames[0].payload.toString(), 'one');
  assert.deepEqual(result.frames[1].payload, Buffer.from([0, 255]));
  assert.deepEqual(result.remaining, third.subarray(0, 5));

  const tail = decodeFrames(Buffer.concat([result.remaining, third.subarray(5)]));
  assert.equal(tail.frames.length, 1);
  assert.equal(tail.frames[0].opcode, 0x9);
  assert.equal(tail.frames[0].payload.toString(), 'probe');
});

test('decodeFrames waits for 64-bit lengths and rejects impossible payload sizes', () => {
  const payload = Buffer.alloc(65536, 0x5a);
  const frame = encodeFrame(0x2, payload);
  assert.equal(frame[1], 127);
  const decoded = decodeFrames(frame);
  assert.equal(decoded.oversized, false);
  assert.deepEqual(decoded.frames[0].payload, payload);

  const header = Buffer.alloc(10);
  header[0] = 0x82;
  header[1] = 127;
  header.writeBigUInt64BE(1n << 63n, 2);
  assert.deepEqual(decodeFrames(header.subarray(0, 9)), {
    frames: [], remaining: header.subarray(0, 9), oversized: false,
  });
  assert.deepEqual(decodeFrames(header), {
    frames: [], remaining: header, oversized: true,
  });
});

test('upgrade buffers split masked frames until a complete JSON message arrives', () => {
  const hub = new WebSocketHub();
  const socket = new FakeSocket({ backpressured: false });
  const messages = [];
  const client = upgrade(hub, socket, (message) => messages.push(message));
  const frame = encodeMaskedFrame(0x1, Buffer.from('{"type":"ping"}'));

  socket.emit('data', frame.subarray(0, 1));
  socket.emit('data', frame.subarray(1, 5));
  assert.deepEqual(messages, []);
  socket.emit('data', frame.subarray(5));

  assert.deepEqual(messages, [{ type: 'ping' }]);
  assert.equal(socket.destroyed, false);
  assert.equal(hub.clients.has(client), true);
  client.close();
});

test('malformed JSON and throwing message callbacks do not close the WebSocket', () => {
  const hub = new WebSocketHub();
  const socket = new FakeSocket({ backpressured: false });
  const client = upgrade(hub, socket, () => { throw new Error('bad message'); });

  socket.emit('data', encodeFrame(0x1, Buffer.from('{')));
  socket.emit('data', encodeFrame(0x1, Buffer.from('{"type":"ping"}')));

  assert.equal(socket.destroyed, false);
  assert.equal(hub.clients.has(client), true);
  client.close();
});

test('ping receives a pong while pong and interleaved malformed data are ignored', () => {
  const hub = new WebSocketHub();
  const socket = new FakeSocket({ backpressured: false });
  const messages = [];
  const client = upgrade(hub, socket, (message) => messages.push(message));
  const input = Buffer.concat([
    encodeMaskedFrame(0x9, Buffer.from('probe')),
    encodeFrame(0x1, Buffer.from('not-json')),
    encodeFrame(0xA, Buffer.from('unsolicited')),
    encodeFrame(0x1, Buffer.from('{"type":"ping"}')),
  ]);

  socket.emit('data', input);

  const frames = sentFrames(socket).frames;
  assert.equal(frames.length, 1);
  assert.equal(frames[0].opcode, 0xA);
  assert.equal(frames[0].payload.toString(), 'probe');
  assert.deepEqual(messages, [{ type: 'ping' }]);
  assert.equal(socket.destroyed, false);
  client.close();
});

test('an incoming close frame gets one normal close reply and makes the client inert', () => {
  const hub = new WebSocketHub();
  const socket = new FakeSocket({ backpressured: false });
  const messages = [];
  const client = upgrade(hub, socket, (message) => messages.push(message));
  const closePayload = Buffer.alloc(2);
  closePayload.writeUInt16BE(1001, 0);

  socket.emit('data', encodeFrame(0x8, closePayload));
  client.close();
  assert.equal(client.send({ type: 'ping' }), false);
  socket.emit('data', encodeFrame(0x1, Buffer.from('{"type":"ping"}')));

  const frames = sentFrames(socket).frames;
  assert.equal(frames.length, 1);
  assert.equal(frames[0].opcode, 0x8);
  assert.equal(frames[0].payload.readUInt16BE(0), 1000);
  assert.deepEqual(messages, []);
  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.size, 0);
});

test('close does not append a close frame to an exhausted outbound queue', () => {
  const message = { type: 'ping' };
  const frameLength = encodeFrame(0x1, Buffer.from(JSON.stringify(message))).length;
  const hub = new WebSocketHub({ maxBufferedBytes: frameLength, slowClientTimeoutMs: 1_000 });
  const socket = new FakeSocket({ backpressured: false });
  const client = upgrade(hub, socket);

  assert.equal(client.send(message), true);
  assert.equal(socket.writableLength, frameLength);
  client.close();

  const frames = sentFrames(socket).frames;
  assert.equal(frames.length, 1);
  assert.equal(frames[0].opcode, 0x1);
  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.size, 0);
});

test('a frame write failure closes with 1011 and evicts the client', () => {
  class WriteFailSocket extends FakeSocket {
    write(data) {
      if (Buffer.isBuffer(data)) throw new Error('write failed');
      return super.write(data);
    }
  }

  const hub = new WebSocketHub();
  const socket = new WriteFailSocket({ backpressured: false });
  const client = upgrade(hub, socket);

  assert.equal(client.send({ type: 'ping' }), false);
  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.has(client), false);
});

test('broadcast isolates serialization failures and evicts the failing client', () => {
  const hub = new WebSocketHub();
  let closed = false;
  const failing = {
    sessionId: null,
    send() { throw new TypeError('cannot serialize'); },
    close() { closed = true; },
  };
  const healthy = fakeClient();
  hub.clients.add(failing);
  hub.clients.add(healthy);

  assert.doesNotThrow(() => hub.broadcast('exec:output', { text: 'ok' }));
  assert.equal(closed, true);
  assert.equal(hub.clients.has(failing), false);
  assert.equal(hub.clients.has(healthy), true);
  assert.equal(healthy.sent.length, 1);
});

test('an oversized inbound frame closes with 1002 before its payload is buffered', () => {
  const hub = new WebSocketHub();
  const socket = new FakeSocket({ backpressured: false });
  const client = upgrade(hub, socket);
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(2n ** 53n, 2);

  socket.emit('data', header);

  const frames = sentFrames(socket).frames;
  assert.equal(frames.length, 1);
  assert.equal(frames[0].opcode, 0x8);
  assert.equal(frames[0].payload.readUInt16BE(0), 1002);
  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.has(client), false);
});

test('an incomplete inbound frame cannot exceed the receive buffer bound', () => {
  const hub = new WebSocketHub();
  const socket = new FakeSocket({ backpressured: false });
  const client = upgrade(hub, socket);
  const chunk = Buffer.alloc(4 * 1024 * 1024 + 1);
  chunk[0] = 0x81;
  chunk[1] = 127;
  chunk.writeBigUInt64BE(BigInt(1024 * 1024), 2);

  socket.emit('data', chunk);

  const frames = sentFrames(socket).frames;
  assert.equal(frames.length, 1);
  assert.equal(frames[0].opcode, 0x8);
  assert.equal(frames[0].payload.readUInt16BE(0), 1009);
  assert.equal(socket.destroyed, true);
  assert.equal(hub.clients.has(client), false);
});

test('closeAll closes every client and clears the hub even when a close throws', () => {
  const hub = new WebSocketHub();
  const firstSocket = new FakeSocket({ backpressured: false });
  const secondSocket = new FakeSocket({ backpressured: false });
  upgrade(hub, firstSocket);
  upgrade(hub, secondSocket);
  let fallbackDestroyed = false;
  hub.clients.add({
    close() { throw new Error('close failed'); },
    socket: { destroy: () => { fallbackDestroyed = true; } },
  });

  assert.doesNotThrow(() => hub.closeAll());

  assert.equal(firstSocket.destroyed, true);
  assert.equal(secondSocket.destroyed, true);
  assert.equal(fallbackDestroyed, true);
  assert.equal(hub.clients.size, 0);
});
