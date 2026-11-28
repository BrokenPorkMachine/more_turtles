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

function upgrade(hub, socket) {
  return hub.handleUpgrade({
    headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25lZQ==' },
  }, socket);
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
