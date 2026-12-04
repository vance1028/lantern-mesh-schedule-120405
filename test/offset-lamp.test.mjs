import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import test from 'node:test';
import { offsetLamp } from '../tools/offset-lamp.mjs';

function packet(operation, slot, request, offset, bytes) {
  const word = Buffer.alloc(10 + bytes.length);
  word.writeUInt16BE(8 + bytes.length, 0);
  word.writeUInt8(operation, 2);
  word.writeUInt8(slot, 3);
  word.writeUInt16BE(request, 4);
  word.writeUInt32BE(offset, 6);
  bytes.copy(word, 10);
  return word;
}

test('旧灯的连续写入与重新上电后的存位读回', { timeout: 3000 }, async (context) => {
  const lamp = offsetLamp();
  context.after(() => lamp.close());
  await once(lamp.server, 'listening');

  async function connect() {
    const socket = createConnection({ port: lamp.server.address().port, host: '127.0.0.1' });
    await once(socket, 'connect');
    return socket;
  }

  async function exchange(socket, word) {
    const reply = once(socket, 'data');
    socket.write(word.subarray(0, 3));
    socket.write(word.subarray(3));
    return (await reply)[0];
  }

  let socket = await connect();
  const bytes = Uint8Array.of(22, 80, 132);
  const first = await exchange(socket, packet(2, 3, 7, 0, Buffer.from(bytes)));
  assert.equal(first.readUInt16BE(3), 7);
  assert.equal(first.readUInt16BE(5), 4);
  assert.equal(first.readUInt32BE(7), 3);
  const mismatch = await exchange(socket, packet(2, 3, 8, 1, Buffer.from(bytes)));
  assert.equal(mismatch.readUInt8(2), 0x81);
  assert.equal(mismatch.readUInt32BE(7), 3);
  const closed = once(socket, 'close');
  lamp.restart();
  await closed;
  socket = await connect();
  const read = await exchange(socket, packet(1, 3, 9, 0, Buffer.alloc(0)));
  assert.equal(read.readUInt16BE(5), 5);
  assert.equal(read.readUInt32BE(7), 0);
});
