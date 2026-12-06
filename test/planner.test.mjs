import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { loadSite, makeRevision } from '../lib/catalog.mjs';
import { DeskService } from '../lib/desk-service.mjs';
import { buildPlan, evaluateRouteRequest, nodeProgramReadiness } from '../lib/planner.mjs';
import { scheduleBursts, findRoutes, burstDurationMs } from '../lib/routing.mjs';
import { loadCapture } from '../tools/device-feed.mjs';

async function buildContext({ clockMs = 30000, markBench = true } = {}) {
  const site = await loadSite();
  const capture = await loadCapture(site.capturePath);
  const service = new DeskService({ contract: site.contract, catalog: site });
  for (const row of capture) service.ingestRow(row);
  if (markBench) {
    const L = service.ledger;
    const mark = (node, slot, programId, { boot = 4, persistent = true } = {}) => {
      const program = site.programs.get(programId);
      let boundary = 0;
      for (const part of program.parts.values()) {
        boundary += part.size;
        L.recordLampEvidence({
          node, slot, program: programId, partName: part.name,
          sha256: part.sha256, size: part.size, endpoint: boundary,
          ranges: [[0, part.size]], digest: part.sha256, persistent,
          complete: true, state: 'verified', boot, source: 'test-protocol-readback',
        });
      }
    };
    mark('a1', 1, 'guide-1');
    mark('a1', 2, 'night-2');
    mark('a1', 3, 'night-3');
    mark('a2', 1, 'guide-1');
    mark('b1', 1, 'guide-1');
    mark('b1', 2, 'night-2');
  }
  service.setClock(clockMs, { reason: 'test' });
  return { site, capture, service };
}

test('排程速率向上取整与台架一致，共用发射机串行而非并行估算', async () => {
  const site = await loadSite();
  const contract = site.contract;
  assert.equal(burstDurationMs(contract.edges.find((e) => e.from === 'rB' && e.to === 'a2'), 380), 2000);
  // 两个共用 rB 发射机的突发同时要求 28000 开始：第二个必须排在第一个结束之后。
  const { bursts, failures } = scheduleBursts(contract, [
    { id: 'a', key: 'rB→a2', bytes: 380 },
    { id: 'b', key: 'rB→b1', bytes: 380 },
  ], { earliestMs: 28000 });
  assert.equal(failures.length, 0);
  const [a, b] = bursts;
  assert.equal(a.startMs, 28000);
  assert.equal(a.endMs, 30000);
  assert.equal(b.startMs, 30000, '共用发射机组必须串行');
  assert.equal(b.endMs, 30000 + Math.ceil((380 * 1000) / 198));
  // 窗口容量不足给出 WINDOW_CAPACITY。
  const bad = scheduleBursts(contract, [{ id: 'big', key: 'gateway→rA', bytes: 5000 }], { earliestMs: 40000 });
  assert.equal(bad.bursts.length, 0);
  assert.equal(bad.failures[0].reason, 'WINDOW_CAPACITY');
});

test('edge 状态与台架掉线集合共同决定可用路径', async () => {
  const site = await loadSite();
  const edgeState = new Map([['rA→a2', { usable: false, atMs: 24000 }]]);
  const routes = findRoutes(site.contract, 'gateway', 'a2', { edgeState });
  assert.ok(routes.some((r) => r.nodes.join('→') === 'gateway→rB→a2'));
  assert.ok(!routes.some((r) => r.nodes.includes('rA') && r.keys.includes('rA→a2')));
  const liveDown = findRoutes(site.contract, 'gateway', 'a2', {
    edgeState,
    disabledLive: new Set(['rB→a2']),
  });
  assert.equal(liveDown.length, 0, '两条到 a2 的路径分别被 edge 状态与台架掉线关闭后应无路由');
  // 仅台架 drop rB→a2、现场 edge 仍认为 rA→a2 可用时，rA 路径仍在。
  const onlyLiveDown = findRoutes(site.contract, 'gateway', 'a2', { disabledLive: new Set(['rB→a2']) });
  assert.ok(onlyLiveDown.some((r) => r.nodes.join('→') === 'gateway→rA→a2'));
});

test('整场计划：night-2 选 west@55200、night-3 选 east@57000 均可行且可回退', async () => {
  const { site, service } = await buildContext();
  service.loadRequests(site.requests.slice(0, 2));
  const plan = service.plan({
    'night-2': { scope: ['west'], startMs: 55200 },
    'night-3': { scope: ['east'], startMs: 57000 },
  });
  const n2 = plan.options.find((o) => o.requestProgram === 'night-2');
  const n3 = plan.options.find((o) => o.requestProgram === 'night-3');
  assert.equal(n2.feasible, true, JSON.stringify(n2.blockers));
  assert.equal(n2.scopeLabel, 'b1');
  assert.equal(n2.startMs, 55200);
  assert.equal(n2.cueSendMs, 55020);
  assert.equal(n2.canReturnToPrevious, true);
  assert.equal(n3.feasible, true, JSON.stringify(n3.blockers));
  assert.equal(n3.startMs, 57000);
  assert.ok(n3.deliveries.some((d) => d.node === 'a2' && d.route.join('→') === 'gateway→rB→a2'));
  assert.ok(plan.contention.some((c) => c.pair.includes('night-3') && c.jointFeasible === false));
  assert.equal(plan.recommendation.level, 'ready');
  // 资源摘要包含各节点存位/电池/链路。
  assert.ok(plan.resourceSummary.nodes.a1.slotsTotal === 3);
  assert.ok(plan.resourceSummary.nodes.b1.service?.awakeThroughMs === 62000);
});

test('40100 换路来件在 rB→a2 剩余窗口不可行，但给出 west 小范围承诺与回退', async () => {
  const { site, service } = await buildContext();
  service.ledger.requests.push(site.requests[0]); // night-2 承诺
  const decision = evaluateRouteRequest({
    contract: site.contract, catalog: site, ledger: service.ledger,
    clockModel: service.clockModel, nowMs: 40100, req: site.requests[2],
  });
  assert.equal(decision.accepted, false);
  assert.ok(decision.failures.some((f) => f.reason === 'WINDOW_CAPACITY'));
  assert.equal(decision.committedStartMs, 55200);
  assert.equal(decision.canReturnToPrevious, true);
  assert.ok(decision.publishableScopes.some((s) => s.scope.join('+') === 'west' && s.currentlyPublishable));
});

test('低电量缩短中继可联系时段，电池截止使路径不可行', async () => {
  const { site, service } = await buildContext();
  service.ingestRow({ arrival: 900, device: 'rB', kind: 'service', data: { node: 'rB', battery: 11, awakeThroughMs: 40000, syncErrorMs: 60 } });
  service.loadRequests(site.requests.slice(0, 2));
  const plan = service.plan({ 'night-3': { scope: ['east'], startMs: 57000 } });
  const n3 = plan.options.find((o) => o.requestProgram === 'night-3');
  assert.equal(n3.feasible, false);
  const text = JSON.stringify(n3.blockers);
  assert.ok(text.includes('可联系时段只到 40000'), text);
});

test('cue 生命周期按启动周期隔离：旧 boot 的取消不能解锁新 boot 的 armed 存位', async () => {
  const { service } = await buildContext();
  const L = service.ledger;
  L.ingest({ arrival: 1, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 4, program: 'night-2', scheduledMs: 55200, status: 'armed', slot: 2 } });
  assert.ok(L.pinnedSlots().has('a2:2'));
  // 旧周期取消回报。
  L.ingest({ arrival: 2, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 4, program: 'night-2', status: 'cancelled', slot: 2 } });
  assert.equal(L.pinnedSlots().has('a2:2'), false);
  // 新周期同节目 armed（新命令），随后到来的旧 boot 结束回报不得关闭它。
  L.ingest({ arrival: 3, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 5, program: 'night-3', scheduledMs: 57000, status: 'armed', slot: 2 } });
  L.ingest({ arrival: 4, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 4, program: 'night-3', status: 'ended', slot: 2 } });
  const pinned = L.pinnedSlots();
  assert.ok(pinned.has('a2:2'));
  assert.equal(pinned.get('a2:2').program, 'night-3');
  assert.equal(pinned.get('a2:2').state, 'armed');
  // 新周期自己的 ended 才释放。
  L.ingest({ arrival: 5, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 5, program: 'night-3', status: 'ended', slot: 2 } });
  assert.equal(L.pinnedSlots().has('a2:2'), false);
});

test('节目修订只换一小段：未变片段凭摘要核验沿用，仅新片段需要补传', async () => {
  const site = await loadSite();
  const base = site.programs.get('night-2');
  const revisedPath = Buffer.concat([base.parts.get('path').bytes, Buffer.from('REV-2026-06-06-替换段'.padEnd(64, 'x'))]);
  const revision = makeRevision(base, 'night-2-rev1', { path: revisedPath });
  site.extraPrograms = new Map([[revision.id, revision]]);
  const service = new DeskService({ contract: site.contract, catalog: site });
  const L = service.ledger;
  // a2 slot2 上已有 v1 night-2 两个片段的协议核验证据。
  for (const part of base.parts.values()) {
    L.recordLampEvidence({ node: 'a2', slot: 2, program: 'night-2', partName: part.name, sha256: part.sha256, size: part.size, ranges: [[0, part.size]], digest: part.sha256, persistent: true, complete: true, state: 'verified', boot: 4, source: 'test' });
  }
  service.setClock(42000);
  const before = nodeProgramReadiness(L, site, 'a2', 'night-2-rev1');
  assert.equal(before.ready, false);
  const intro = before.parts.find((p) => p.name === 'intro');
  const path = before.parts.find((p) => p.name === 'path');
  assert.equal(intro.reused, true, '未变 intro 应按摘要沿用');
  assert.equal(intro.ready, true);
  assert.equal(path.ready, false);
  assert.deepEqual(before.missingParts, ['path']);
  // 修订 path 写入并核验后，整笔修订可开播。
  L.recordLampEvidence({ node: 'a2', slot: 2, program: 'night-2-rev1', partName: 'path', sha256: revision.parts.get('path').sha256, size: revisedPath.length, ranges: [[0, revisedPath.length]], digest: revision.parts.get('path').sha256, persistent: true, complete: true, state: 'verified', boot: 4, source: 'test-revision' });
  const after = nodeProgramReadiness(L, site, 'a2', 'night-2-rev1');
  assert.equal(after.ready, true);
  assert.equal(after.parts.find((p) => p.name === 'intro').reused, true);
  assert.equal(after.parts.find((p) => p.name === 'path').reused, false);
});
