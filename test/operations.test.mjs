import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import test from 'node:test';
import { loadSite } from '../lib/catalog.mjs';
import { DeskService } from '../lib/desk-service.mjs';
import { FeedClient } from '../lib/clients/feed-client.mjs';
import { RangeLampClient } from '../lib/clients/range-client.mjs';
import { landProgramRanges } from '../lib/dispatcher.mjs';
import { startFeed } from '../tools/device-feed.mjs';
import { rangeLamp } from '../tools/range-lamp.mjs';

const discard = () => new Writable({ write(_chunk, _enc, done) { done(); } });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('收齐核验后才发 cue；灯端存储通道离线不影响网关承诺，结束回报前存位不释放', { timeout: 15000 }, async (context) => {
  const site = await loadSite();
  const feed = startFeed(0, [], discard());
  await once(feed.server, 'listening');
  const lamp = rangeLamp(0);
  await once(lamp.server, 'listening');

  const feedClient = new FeedClient({ port: feed.server.address().port, reconnectMs: 60 });
  const rangeClients = new Map([['a2', new RangeLampClient({ baseUrl: `http://127.0.0.1:${lamp.server.address().port}` })]]);
  const service = new DeskService({ contract: site.contract, catalog: site, feed: feedClient, rangeClients });
  context.after(() => {
    feedClient.close();
    feed.disconnect();
    feed.server.close();
    lamp.server.close();
  });
  feedClient.start();
  await feedClient.waitForConnect();
  await wait(40);

  // 先把 night-3 两个片段完整写入并核验（收齐证据）。
  await landProgramRanges({
    client: rangeClients.get('a2'), ledger: service.ledger, node: 'a2', slot: 2,
    program: site.programs.get('night-3'), options: { chunkSize: 1024, flush: true },
  });

  // 未收齐时 sendCue 必须拒绝（用一个不存在的节目片段状态）。
  assert.throws(() => service.sendCue({ node: 'a2', program: 'night-2', scheduledMs: 57000 }), /拒绝开播/);

  service.setClock(56800);
  const cue = service.sendCue({ node: 'a2', program: 'night-3', scheduledMs: 57000, latestEndMs: 69100, boot: 4 });
  assert.equal(cue.delivered, true);

  // 灯端 HTTP 存储通道离线（台架 offline -> 503）；网关 cue 通道是独立路径。
  lamp.control('offline');
  const ping = await rangeClients.get('a2').ping();
  assert.equal(ping.online, false);

  // 现场经网关录入 armed 与 play：发过开播指令的离线灯仍可能按计划亮起。
  feed.send(JSON.stringify({ arrival: 101, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 4, program: 'night-3', scheduledMs: 57000, latestEndMs: 69100, status: 'armed' } }));
  await wait(70);
  feed.send(JSON.stringify({ arrival: 102, device: 'a2', kind: 'play', data: { node: 'a2', boot: 4, program: 'night-3', sinceMs: 2390 } }));
  await wait(70);

  const pinned = service.ledger.pinnedSlots();
  assert.ok(pinned.has('a2:2'), 'armed cue 占用存位');
  assert.equal(pinned.get('a2:2').state, 'armed');
  const cueView = [...service.ledger.cues.values()].find((c) => c.node === 'a2' && c.program === 'night-3' && c.boot === 4);
  assert.equal(cueView.state, 'armed');
  const play = service.ledger.latestPlay('a2');
  assert.equal(play.data.program, 'night-3');

  // 灯恢复在线：离线期间存储内容未丢。
  lamp.control('online');
  const introSha = site.programs.get('night-3').parts.get('intro').sha256;
  const readback = await rangeClients.get('a2').getFragment(2, introSha);
  assert.equal(readback.digest, introSha);

  // 没有结束/取消证实前，存位不能交给下一份同时段节目。
  assert.ok(service.ledger.pinnedSlots().has('a2:2'));
  feed.send(JSON.stringify({ arrival: 103, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 4, program: 'night-3', scheduledMs: 57000, status: 'ended' } }));
  await wait(70);
  assert.equal(service.ledger.pinnedSlots().has('a2:2'), false, '设备证实结束后才释放存位');
});
