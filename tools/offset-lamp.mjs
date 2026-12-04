import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

const statusReply = 0x80;
const replyBytes = 13;
const maxBodyBytes = 512;
const maxSlotBytes = 8192;

export function offsetLamp({ port = 0, boot = 4 } = {}) {
  let epoch = boot;
  const slots = new Map();
  const sessions = new Set();
  let start = performance.now();

  function onMessage(body, socket) {
    if (body.length < 8) {
      socket.destroy();
      return;
    }
    const operation = body.readUInt8(0);
    const slot = body.readUInt8(1);
    const request = body.readUInt16BE(2);
    const offset = body.readUInt32BE(4);
    const piece = body.subarray(8);
    const contents = slots.get(slot) ?? Buffer.alloc(0);
    let length = contents.length;
    let status = 0;

    if (![1, 2, 3].includes(slot)) {
      status = 3;
    } else if (operation === 1 && piece.length === 0) {
      status = 0;
    } else if (operation === 2 && piece.length > 0) {
      if (offset === length && length + piece.length <= maxSlotBytes) {
        length += piece.length;
        slots.set(slot, Buffer.concat([contents, piece]));
      } else {
        status = offset === length ? 2 : 1;
      }
    } else if (operation === 3 && piece.length === 0) {
      slots.delete(slot);
      length = 0;
    } else {
      status = 2;
    }

    const reply = Buffer.alloc(2 + replyBytes);
    reply.writeUInt16BE(replyBytes, 0);
    reply.writeUInt8(statusReply | status, 2);
    reply.writeUInt16BE(request, 3);
    reply.writeUInt16BE(epoch, 5);
    reply.writeUInt32BE(length, 7);
    reply.writeUInt32BE(Math.floor(performance.now() - start) >>> 0, 11);
    socket.write(reply);
  }

  const server = createServer((socket) => {
    sessions.add(socket);
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 2) {
        const size = buffered.readUInt16BE(0);
        if (size < 8 || size > maxBodyBytes) {
          socket.destroy();
          return;
        }
        if (buffered.length < size + 2) return;
        onMessage(buffered.subarray(2, size + 2), socket);
        buffered = buffered.subarray(size + 2);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => sessions.delete(socket));
  });
  server.listen(port, '127.0.0.1');

  function disconnect() {
    for (const socket of sessions) socket.destroy();
  }

  return {
    server,
    restart() {
      epoch = (epoch + 1) & 0xffff;
      start = performance.now();
      slots.delete(3);
      disconnect();
    },
    close() {
      disconnect();
      server.close();
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const lamp = offsetLamp({ port: Number(process.argv[2] ?? 0) });
  lamp.server.on('listening', () => process.stdout.write(`${JSON.stringify({ port: lamp.server.address().port })}\n`));
  const controls = createInterface({ input: process.stdin, crlfDelay: Infinity });
  controls.on('line', (line) => {
    if (line === 'restart') lamp.restart();
    else if (line === 'quit') controls.close();
  });
  controls.on('close', lamp.close);
}
