import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import test from 'node:test';
import { loadCapture, startFeed } from '../tools/device-feed.mjs';

test('接线台按记录顺序交付报文并保留设备指令', { timeout: 3000 }, async (context) => {
  const capture = await loadCapture('site/capture.ndjson');
  const station = JSON.parse(await readFile('site/contract.json', 'utf8'));
  assert.ok(capture.length >= 2);
  assert.equal(new Set(capture.map((row) => row.arrival)).size, capture.length);
  for (const row of capture) {
    assert.ok(station.types.includes(row.kind), row.kind);
    assert.ok(typeof row.device === 'string' && row.device.length);
    assert.ok(row.data && typeof row.data === 'object');
  }

  const logs = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      logs.push(JSON.parse(chunk));
      this.emit('logged');
      done();
    },
  });
  const feed = startFeed(0, capture, output);
  context.after(() => { feed.disconnect(); feed.server.close(); });
  await once(feed.server, 'listening');
  assert.equal(feed.step(), 0);
  const serverConnected = once(feed.server, 'connection');
  const first = createConnection({ host: '127.0.0.1', port: feed.server.address().port });
  await serverConnected;
  const reader = createInterface({ input: first, crlfDelay: Infinity });
  const line = once(reader, 'line');
  assert.equal(feed.step(), 1);
  assert.deepEqual(JSON.parse((await line)[0]), capture[0]);

  const writeLogged = once(output, 'logged');
  const message = JSON.stringify({ op: 'probe', id: 'wire-check' });
  first.write(`${message}\n`);
  await writeLogged;
  assert.deepEqual(logs, [{ received: message }]);
  const closed = once(first, 'close');
  feed.disconnect();
  await closed;

  const serverReconnected = once(feed.server, 'connection');
  const second = createConnection({ host: '127.0.0.1', port: feed.server.address().port });
  await serverReconnected;
  const reconnected = createInterface({ input: second, crlfDelay: Infinity });
  const next = once(reconnected, 'line');
  assert.equal(feed.step(), 1);
  assert.deepEqual(JSON.parse((await next)[0]), capture[1]);
});
