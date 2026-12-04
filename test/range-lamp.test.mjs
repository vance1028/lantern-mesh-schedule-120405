import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { rangeLamp } from '../tools/range-lamp.mjs';

test('新灯的稀疏写入、摘要核验和掉电保留', { timeout: 3000 }, async (context) => {
  const lamp = rangeLamp();
  await once(lamp.server, 'listening');
  context.after(() => lamp.server.close());
  const bytes = Buffer.from('水岸');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const path = `http://127.0.0.1:${lamp.server.address().port}/slots/1/${digest}`;
  const upload = (start, end, flush = '') => fetch(path, {
    method: 'PUT', headers: { 'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}`, 'X-Flush': flush },
    body: bytes.subarray(start, end),
  });
  const partial = await (await upload(3, 6)).json();
  assert.deepEqual(partial.ranges, [[3, 6]]);
  assert.equal(partial.digest, null);
  const completed = await (await upload(0, 3, 'yes')).json();
  assert.deepEqual(completed.ranges, [[0, 6]]);
  assert.equal(completed.digest, digest);
  assert.equal(completed.persistent, true);
  lamp.control('restart');
  const current = await (await fetch(path)).json();
  assert.equal(current.boot, 5);
  assert.equal(current.digest, digest);
});
