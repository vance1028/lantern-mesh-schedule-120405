import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import test from 'node:test';
import { loadSite } from '../lib/catalog.mjs';
import { DeskService } from '../lib/desk-service.mjs';
import { RelayClient } from '../lib/clients/relay-client.mjs';
import { RangeLampClient } from '../lib/clients/range-client.mjs';
import { OffsetLampClient } from '../lib/clients/offset-client.mjs';
import { FeedClient } from '../lib/clients/feed-client.mjs';
import { deliverProgram } from '../lib/dispatcher.mjs';
import { nodeProgramReadiness } from '../lib/planner.mjs';
import { startFeed } from '../tools/device-feed.mjs';
import { rangeLamp } from '../tools/range-lamp.mjs';
import { offsetLamp } from '../tools/offset-lamp.mjs';
import { relayLink } from '../tools/relay-link.mjs';

const discard = () => new Writable({ write(_c, _e, done) { done(); } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('deliverProgram 高层路径：night-3 经 rB 两跳送达新灯 a2 并摘要核验', { timeout: 15000 }, async (context) => {
  const site = await loadSite();
  const relay = relayLink(site.contract, 0);
  await once(relay.server, 'listening');
  const lamp = rangeLamp(0);
  await once(lamp.server, 'listening');
  context.after(() => { relay.server.close(); lamp.server.close(); });

  const relayClient = new RelayClient({ baseUrl: `http://127.0.0.1:${relay.server.address().port}` });
  const rangeClients = new Map([['a2', new RangeLampClient({ baseUrl: `http://127.0.0.1:${lamp.server.address().port}` })]]);
  const service = new DeskService({ contract: site.contract, catalog: site, relay: relayClient, relayControl: (line) => relay.control(line), rangeClients });
  service.setClock(30000);

  const result = await deliverProgram({
    contract: site.contract, catalog: site, ledger: service.ledger,
    relayClient, relayHandle: relay, lampClients: { offset: new Map(), ranges: rangeClients },
    programId: 'night-3', node: 'a2', slot: 2, route: ['gateway', 'rB', 'a2'], earliestMs: 30000,
  });
  assert.equal(result.landed.kind, 'ranges');
  assert.equal(result.landed.parts.length, 2);
  assert.ok(result.landed.parts.every((p) => p.complete && p.persistent));
  const readiness = nodeProgramReadiness(service.ledger, site, 'a2', 'night-3');
  assert.equal(readiness.ready, true);
  // 中继事实包含每个突发的 sent。
  const sentIds = service.ledger.hopEvents.filter((e) => e.status === 'sent').map((e) => e.id);
  assert.ok(sentIds.includes('night-3-intro-h1-rB-a2'));
  assert.ok(sentIds.includes('night-3-path-h1-rB-a2'));
  // 此时 sendCue 前置校验通过（无 feed 也会登记指令）。
  const cue = service.sendCue({ node: 'a2', program: 'night-3', scheduledMs: 57000, boot: 4 });
  assert.equal(cue.readiness.ready, true);
  assert.equal(cue.delivered, false); // 未接网关通道
});

test('deliverProgram 高层路径：guide-1 经 rA 送达旧灯 a1，端点等于节目图像长度', { timeout: 15000 }, async (context) => {
  const site = await loadSite();
  const relay = relayLink(site.contract, 0);
  await once(relay.server, 'listening');
  const lamp = offsetLamp({ port: 0, boot: 4 });
  await once(lamp.server, 'listening');
  context.after(() => { relay.server.close(); lamp.close(); });

  const relayClient = new RelayClient({ baseUrl: `http://127.0.0.1:${relay.server.address().port}` });
  const offsetClients = new Map([['a1', new OffsetLampClient({ port: lamp.server.address().port })]]);
  const service = new DeskService({ contract: site.contract, catalog: site, relay: relayClient, relayControl: (line) => relay.control(line), offsetClients });
  service.setClock(30000);

  const result = await deliverProgram({
    contract: site.contract, catalog: site, ledger: service.ledger,
    relayClient, relayHandle: relay, lampClients: { offset: offsetClients, ranges: new Map() },
    programId: 'guide-1', node: 'a1', slot: 1, route: ['gateway', 'rA', 'a1'], earliestMs: 30000,
  });
  assert.equal(result.landed.kind, 'offset');
  assert.equal(result.landed.endpoint, 980 + 1240);
  const progress = await offsetClients.get('a1').readProgress(1);
  assert.equal(progress.endpoint, 2220);
  assert.equal(progress.boot, 4);
  const readiness = nodeProgramReadiness(service.ledger, site, 'a1', 'guide-1');
  assert.equal(readiness.ready, true);
});

test('网关 NDJSON 客户端断线后自动重连并继续收报', { timeout: 10000 }, async (context) => {
  const capture = [
    { arrival: 1, device: 'x', kind: 'store', data: { node: 'x', slot: 1, program: 'p', parts: ['intro'] } },
    { arrival: 2, device: 'x', kind: 'play', data: { node: 'x', boot: 1, program: 'p', sinceMs: 0 } },
  ];
  const feed = startFeed(0, capture, discard());
  context.after(() => { feed.disconnect(); feed.server.close(); });
  await once(feed.server, 'listening');

  const client = new FeedClient({ port: feed.server.address().port, reconnectMs: 60 });
  const rows = [];
  client.on('row', (row) => rows.push(row));
  client.start();
  await client.waitForConnect();
  await wait(40); // 等接线台服务端把新连接登记进 clients 集合
  assert.equal(feed.step(1), 1);
  await wait(50);
  assert.equal(rows.length, 1);

  const disconnected = once(client, 'disconnect');
  feed.disconnect();
  await disconnected;
  const reconnected = once(client, 'connect');
  await reconnected;
  await wait(60);
  assert.equal(client.connected, true);

  assert.equal(feed.step(1), 1);
  await wait(100);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].arrival, 2);
  client.close();
});
