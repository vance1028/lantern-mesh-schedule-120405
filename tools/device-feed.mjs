import { createServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

export async function loadCapture(path) {
  const content = await readFile(path, 'utf8');
  return content.trimEnd().split('\n').map((line) => JSON.parse(line));
}

export function startFeed(port, capture, output = process.stdout) {
  const clients = new Set();
  let position = 0;
  const server = createServer((socket) => {
    clients.add(socket);
    const input = createInterface({ input: socket, crlfDelay: Infinity });
    input.on('line', (line) => {
      output.write(`${JSON.stringify({ received: line })}\n`);
    });
    socket.on('error', (error) => {
      output.write(`${JSON.stringify({ connectionError: error.code })}\n`);
    });
    socket.on('close', () => clients.delete(socket));
  });
  server.listen(port, '127.0.0.1');
  return {
    server,
    send(raw) {
      if (clients.size === 0) return 0;
      for (const client of clients) client.write(`${raw}\n`);
      return clients.size;
    },
    step(count = 1) {
      let sent = 0;
      while (sent < count && position < capture.length && this.send(JSON.stringify(capture[position]))) {
        position += 1;
        sent += 1;
      }
      return sent;
    },
    disconnect() {
      for (const socket of clients) socket.destroy();
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const capture = await loadCapture(process.argv[3] ?? 'site/capture.ndjson');
  const port = Number(process.argv[2] ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('端口必须在 0 到 65535 之间');
  const feed = startFeed(port, capture);
  feed.server.on('listening', () => process.stdout.write(`${JSON.stringify({ port: feed.server.address().port })}\n`));
  const consoleInput = createInterface({ input: process.stdin, crlfDelay: Infinity });
  consoleInput.on('line', (line) => {
    try {
      const message = JSON.parse(line);
      if (message.op === 'step' && Number.isSafeInteger(message.count) && message.count >= 1) {
        process.stdout.write(`${JSON.stringify({ sent: feed.step(message.count) })}\n`);
      } else if (message.op === 'frame' && message.frame && typeof message.frame === 'object') {
        process.stdout.write(`${JSON.stringify({ recipients: feed.send(JSON.stringify(message.frame)) })}\n`);
      } else if (message.op === 'disconnect') {
        feed.disconnect();
      } else if (message.op === 'quit') {
        consoleInput.close();
      } else {
        process.stdout.write(`${JSON.stringify({ error: '无法识别的台架命令' })}\n`);
      }
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
    }
  });
  consoleInput.on('close', () => {
    feed.disconnect();
    feed.server.close();
  });
}
