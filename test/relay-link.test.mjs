import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { relayLink } from '../tools/relay-link.mjs';

test('共用发射机拒绝撞窗，同一次链路重启提前结束待发突发', { timeout: 3000 }, async (context) => {
  const config = JSON.parse(await readFile('site/contract.json', 'utf8'));
  const relay = relayLink(config);
  await once(relay.server, 'listening');
  context.after(() => relay.server.close());
  const root = `http://127.0.0.1:${relay.server.address().port}/relay`;
  const packet = (id, to, time, epoch = 1) => fetch(root + '/burst', { method: 'POST',
    headers: { 'X-Burst-Id': id, 'X-From': 'rB', 'X-To': to, 'X-Offset': '0', 'X-Start-Ms': String(time), 'X-Epoch': String(epoch) },
    body: Buffer.alloc(380, 9),
  });
  assert.equal((await packet('a-start', 'a2', 28000)).status, 202);
  assert.equal((await packet('b-overlap', 'b1', 29000)).status, 409);
  assert.equal((await packet('b-later', 'b1', 30000)).status, 202);
  relay.control('clock 30000');
  relay.control('restart');
  const proofs = await (await fetch(root + '/status?after=2')).json();
  assert.equal(proofs.epoch, 2);
  assert.deepEqual(proofs.events.map(({ id, status }) => [id, status]), [['a-start', 'sent'], ['b-later', 'interrupted']]);
  assert.equal((await packet('latest', 'b1', 33000)).status, 409);
  assert.equal((await packet('latest', 'b1', 33000, 2)).status, 202);
});
