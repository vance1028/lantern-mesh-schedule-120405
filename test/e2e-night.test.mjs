import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { runNightScenario, closeNight } from '../lib/night-scenario.mjs';
import { createDeskHttpServer } from '../lib/http-server.mjs';
import { nodeProgramReadiness } from '../lib/planner.mjs';

test('整晚端到端模拟：全部业务断言通过，HTTP 值班入口可读', { timeout: 60000 }, async (context) => {
  const result = await runNightScenario({});
  const httpServer = createDeskHttpServer(result.handles.service);
  context.after(async () => {
    await new Promise((resolve) => httpServer.close(resolve));
    await closeNight(result.handles);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const base = `http://127.0.0.1:${httpServer.address().port}`;

  assert.equal(result.ok, true, result.error?.message ?? result.checks.filter((c) => !c.ok).map((c) => `${c.name}:${c.detail}`).join(' | '));
  assert.ok(result.checks.length >= 30, `检查项数量 ${result.checks.length}`);
  assert.ok(result.checks.every((c) => c.ok));

  const L = result.handles.service.ledger;
  // 周期隔离与最终状态。
  assert.equal(L.currentBoot('a2'), 5, 'a2 经历断电后处于 boot5');
  assert.equal(L.relayEpoch, 2, '中继经历 restart 后 epoch=2');
  assert.ok(L.hopEvents.some((e) => e.id === 'night-3-path-h1-rB-a2' && e.status === 'interrupted'));
  assert.ok(L.hopEvents.some((e) => e.id === 'night-3-path-rB-a2-retry1' && e.status === 'sent'));
  // 旧 boot3 的完整 night-2 回执没有被当成当前周期内容。
  const readiness = nodeProgramReadiness(L, result.handles.site, 'a2', 'night-2');
  assert.equal(readiness.ready, false);
  // 当晚决策与组同步。
  assert.equal(result.syncEast.guaranteedWithin, true);
  assert.ok(result.syncEast.worstCaseGapMs <= 140);
  assert.equal(result.rr3.accepted, false);
  assert.equal(result.rr3.committedStartMs, 55200);

  // HTTP API 冒烟。
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.ok(state.ledger.counts.reports >= 39, `reports=${state.ledger.counts.reports}`);
  assert.ok(state.ledger.fragmentTree.a2?.[2]?.['night-3']);
  const plan = await (await fetch(`${base}/api/plan`)).json();
  assert.ok(Array.isArray(plan.options) && plan.options.length >= 3, `options=${plan.options?.length}`);
  assert.ok(plan.routeDecisions.length >= 1);
  const sync = await (await fetch(`${base}/api/sync/east`)).json();
  assert.equal(sync.toleranceMs, 140);
  const dashboard = await fetch(`${base}/`);
  assert.equal(dashboard.status, 200);
  const html = await dashboard.text();
  assert.ok(html.includes('节目下发与运行台'));

  // trace 接口按节点返回证据。
  const traceA2 = await (await fetch(`${base}/api/trace/a2`)).json();
  assert.equal(traceA2.node, 'a2');
  assert.ok(traceA2.writes.length > 0);
  assert.ok(traceA2.hops.some((e) => e.key?.endsWith('→a2')), JSON.stringify(traceA2.hops?.map((h) => h.key)));
});
