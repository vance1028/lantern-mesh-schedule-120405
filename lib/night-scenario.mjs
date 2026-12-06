// 同一晚的端到端模拟：在进程内启动全部四类真实台架（接线台 NDJSON、
// 旧灯二进制、新灯 HTTP、中继空口 HTTP），按 site/capture.ndjson 重建现场
// 台账，受理 desk-requests 来件，执行规划-下发-故障-换路-开播-核验-回退全流程。
//
// 时间线严格尊重 capture 的周期语义：
//  - a2 的 arrival 11/18（night-2 片段、乃至完整回执）都属于旧 boot 3，
//    且 persistent=false；当前 boot 4 上 a2 只保留持久的 guide-1（arrival 2），
//    正在播 guide-1（arrival 19，boot4）。值班台必须用真实读回戳破
//    “最后一份完整回执来自已丢片段旧周期”的假象。
//  - 模拟中再对 a2 做一次短时断电（boot4→5）：已 X-Flush 的 guide-1 与
//    刚补传并 flush 的 night-3 必须 survive，随后 cue 一律使用新 boot5。
//  - 中继在 night-3 path 末跳遭遇 drop/interrupted，恢复后用新突发编号补传，
//    并再做一次 relay restart（epoch 1→2），旧周期事实仍可查。
//
// 该运行器同时被 tools/desk.mjs night（值班演示入口）和
// test/e2e-night.test.mjs（端到端断言）使用，保证演示与验证是同一条路径。

import { once } from 'node:events';
import { Writable } from 'node:stream';
import { loadSite } from './catalog.mjs';
import { DeskService } from './desk-service.mjs';
import { FeedClient } from './clients/feed-client.mjs';
import { OffsetLampClient } from './clients/offset-client.mjs';
import { RangeLampClient } from './clients/range-client.mjs';
import { RelayClient } from './clients/relay-client.mjs';
import { loadCapture, startFeed } from '../tools/device-feed.mjs';
import { offsetLamp } from '../tools/offset-lamp.mjs';
import { rangeLamp } from '../tools/range-lamp.mjs';
import { relayLink } from '../tools/relay-link.mjs';
import { scheduleRouteTransfer } from './routing.mjs';
import { postBurstWithBytes, pollRelay, landProgramOffset, landProgramRanges, landRangePart } from './dispatcher.mjs';
import { nodeProgramReadiness, evaluateRouteRequest } from './planner.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, { timeoutMs = 3000, intervalMs = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待条件超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

function silentOutput() {
  return new Writable({ write(_chunk, _enc, done) { done(); } });
}

/**
 * 运行整晚模拟。返回 { ok, checks, trace, plan, syncEast, syncGuideEast, rr3,
 * finalSnapshot, handles, error? }。handles 由调用方关闭。
 */
export async function runNightScenario({ verbose = false } = {}) {
  const checks = [];
  const trace = [];
  const handles = {};
  let service = null;
  let scenarioError = null;
  let plan = null;
  let finalPlan = null;
  let syncEast = null;
  let syncGuideEast = null;
  let rr3 = null;
  let finalSnapshot = null;

  const say = (phase, text, extra = {}) => {
    const entry = { atMs: service?.clock?.nowMs ?? null, phase, text, ...extra };
    trace.push(entry);
    if (verbose) console.log(`[${String(entry.atMs).padStart(6)}ms] ${phase} · ${text}`);
  };
  const check = (name, condition, detail = '') => {
    const ok = Boolean(condition);
    checks.push({ name, ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    say(ok ? 'check-ok' : 'check-FAIL', `${name}：${ok ? '通过' : '不通过'}${detail ? `（${detail}）` : ''}`);
    if (!ok) throw new Error(`断言失败：${name} ${detail}`);
  };

  try {
    // ---- 1. 资料与台架 -----------------------------------------------------
    const site = await loadSite();
    const { contract, requests } = site;
    const capture = await loadCapture(site.capturePath);
    handles.site = site;

    handles.feed = startFeed(0, capture, silentOutput());
    await once(handles.feed.server, 'listening');
    handles.a1Bench = offsetLamp({ port: 0, boot: 4 });
    await once(handles.a1Bench.server, 'listening');
    handles.a2Bench = rangeLamp(0);
    await once(handles.a2Bench.server, 'listening');
    handles.b1Bench = rangeLamp(0);
    await once(handles.b1Bench.server, 'listening');
    handles.relayBench = relayLink(contract, 0);
    await once(handles.relayBench.server, 'listening');

    handles.feedClient = new FeedClient({ port: handles.feed.server.address().port, reconnectMs: 120 });
    handles.relayClient = new RelayClient({ baseUrl: `http://127.0.0.1:${handles.relayBench.server.address().port}` });
    handles.offsetClients = new Map([['a1', new OffsetLampClient({ port: handles.a1Bench.server.address().port })]]);
    handles.rangeClients = new Map([
      ['a2', new RangeLampClient({ baseUrl: `http://127.0.0.1:${handles.a2Bench.server.address().port}` })],
      ['b1', new RangeLampClient({ baseUrl: `http://127.0.0.1:${handles.b1Bench.server.address().port}` })],
    ]);

    service = new DeskService({
      contract,
      catalog: site,
      feed: handles.feedClient,
      relay: handles.relayClient,
      relayControl: (line) => handles.relayBench.control(line),
      offsetClients: handles.offsetClients,
      rangeClients: handles.rangeClients,
    });
    handles.service = service;
    handles.feedClient.start();
    await handles.feedClient.waitForConnect();
    say('boot', '四类台架已在回环地址启动，网关通道已连接');

    const inject = async (row) => {
      const before = service.ledger.rows.length;
      handles.feed.send(JSON.stringify(row));
      await waitUntil(() => service.ledger.rows.length >= before + 1, { label: `ingest ${row.kind}` });
    };

    const seedRanges = async (node, slot, program, flush) => landProgramRanges({
      client: handles.rangeClients.get(node),
      ledger: service.ledger, node, slot, program,
      options: { chunkSize: 1024, flush, shuffle: false },
    });

    // ---- 2. 按 capture 当前周期终态播种灯端台架（真实写入协议） ---------------
    // a1 旧灯 boot4：3 个存位分别是 guide-1 / night-2 / night-3 连续字节流。
    await landProgramOffset({ client: handles.offsetClients.get('a1'), ledger: service.ledger, node: 'a1', slot: 1, program: site.programs.get('guide-1') });
    await landProgramOffset({ client: handles.offsetClients.get('a1'), ledger: service.ledger, node: 'a1', slot: 2, program: site.programs.get('night-2') });
    await landProgramOffset({ client: handles.offsetClients.get('a1'), ledger: service.ledger, node: 'a1', slot: 3, program: site.programs.get('night-3') });
    // a2 新灯 boot4：只有持久的 guide-1 slot1（旧 boot3 的持久 store 可跨重启保留）；
    // night-2 的完整回执属于已丢失的 boot3 非持久写入，当前台架上不存在。
    await seedRanges('a2', 1, site.programs.get('guide-1'), true);
    // b1 新灯 boot4：slot1 guide-1 持久；slot2 night-2 持久（对应 arrival 7）。
    await seedRanges('b1', 1, site.programs.get('guide-1'), true);
    await seedRanges('b1', 2, site.programs.get('night-2'), true);
    say('seed', '灯端台架按当前周期终态播种（a2 无当前周期 night-2；b1 两版齐全）');

    // ---- 3. 回放接线台录入记录，重建台账 -------------------------------------
    handles.feed.step(capture.length);
    await waitUntil(() => service.ledger.rows.length >= capture.length, { label: 'capture replay' });
    check('capture 19 条记录全部入台账', service.ledger.rows.length >= 19, `${service.ledger.rows.length} rows`);
    check('arrival 18 的完整 night-2 回执属于 a2 旧 boot3（陷阱数据保留原样）',
      service.ledger.rows.find((r) => r.arrival === 18)?.data.boot === 3 &&
      service.ledger.rows.find((r) => r.arrival === 18)?.data.parts.length === 2);
    check('当前 boot 映射为 a2=4（sync/play arrival17/19）', service.ledger.currentBoot('a2') === 4);
    check('rA→a2 掉线与 rB→a2 恢复的 edge 状态入台账',
      service.ledger.edgeState.get('rA→a2')?.usable === false && service.ledger.edgeState.get('rB→a2')?.usable === true);

    service.setClock(28900, { reason: 'capture 最新现场时刻（a2 sync/play 28900）' });
    service.loadRequests(requests.slice(0, 2));
    say('intake', '已受理 night-2 / night-3 两笔已确认时段承诺');

    const assessment = await service.assess();
    say('assess', `灯端读回核验完成，错误 ${assessment.errors.length} 项`, { errors: assessment.errors });
    check('初始核验无协议错误', assessment.errors.length === 0, JSON.stringify(assessment.errors));
    const a2N2 = nodeProgramReadiness(service.ledger, site, 'a2', 'night-2');
    check('真实读回戳破旧回执：a2 当前 boot4 没有 night-2（arrival18 是 boot3 旧周期）',
      a2N2.ready === false && a2N2.missingParts.length === 2 && a2N2.boot === 4,
      `boot=${a2N2.boot} missing=${JSON.stringify(a2N2.missingParts)}`);
    const a2GuideBefore = nodeProgramReadiness(service.ledger, site, 'a2', 'guide-1');
    check('a2 slot1 guide-1 在当前 boot4 经读回核验且持久', a2GuideBefore.ready === true && a2GuideBefore.persistent === true);

    // ---- 4. 值班决策：night-2 走预认可 west；night-3 走 east（a2 必须补传） ---
    service.setClock(30000, { reason: '值班台开始编排今晚发布' });
    const decisions = {
      'night-2': { scope: ['west'], startMs: 55200 },
      'night-3': { scope: ['east'], startMs: 57000 },
    };
    plan = service.plan(decisions);
    const n2Option = plan.options.find((o) => o.requestProgram === 'night-2');
    const n3Option = plan.options.find((o) => o.requestProgram === 'night-3');
    check('night-2 选定 west(b1) 范围可在 55200 承诺开播', n2Option?.feasible === true && n2Option.startMs === 55200,
      JSON.stringify(n2Option?.blockers));
    check('night-3 选定 east(a1+a2)，a2 经 gateway→rB→a2 补传且排程落在窗口内',
      n3Option?.feasible === true && n3Option.startMs === 57000 &&
      n3Option.deliveries.some((d) => d.node === 'a2' && d.route.join('→') === 'gateway→rB→a2'),
      JSON.stringify(n3Option?.blockers));
    check('两节目在 rB→a2 的竞争被定量识别（各自可过、合发不可行）',
      plan.contention.some((c) => c.pair.includes('night-3') && c.jointFeasible === false));
    check('三灯 guide-1 持久存位构成回退上一轮能力',
      n2Option.canReturnToPrevious === true && n3Option.canReturnToPrevious === true);

    // b1 旧 guide-1 cue（arrival 12 armed 24000/latestEnd 34900）收到结束回报，释放存位。
    await inject({ arrival: 21, device: 'b1', kind: 'cue', data: { node: 'b1', boot: 4, program: 'guide-1', scheduledMs: 24000, latestEndMs: 34900, status: 'ended' } });
    check('b1 guide-1 旧 cue 结束后不再 pin 存位', !service.ledger.pinnedSlots().has('b1:1'));
    // b1 时钟锚点（用于把 b1 本地开播时刻换算回节目时间）。
    await inject({ arrival: 22, device: 'b1', kind: 'sync', data: { node: 'b1', boot: 4, localMs: 12000, siteMs: 40000, toleranceMs: 30 } });

    // ---- 5. 关键补传 night-3 → a2：真实中继排程 + 中途 drop/恢复/新编号补传 ----
    const n3 = site.programs.get('night-3');
    const route = { nodes: ['gateway', 'rB', 'a2'], keys: ['gateway→rB', 'rB→a2'] };
    const schedule = scheduleRouteTransfer(contract, route, n3, { earliestMs: 30000 });
    check('night-3 两跳四突发排程通过台架同款窗口/互斥计算', schedule.failures.length === 0, schedule.failures.map((f) => f.detail).join(';'));
    const epoch = service.ledger.relayEpoch;
    const bytesByPart = new Map([...n3.parts.values()].map((p) => [p.name, p.bytes]));
    for (const burst of schedule.bursts) {
      const posted = await postBurstWithBytes(handles.relayClient, burst, bytesByPart.get(burst.partName), epoch);
      if (posted.status !== 202 && posted.status !== 200) {
        throw new Error(`突发受理失败 ${burst.id}: ${posted.status} ${posted.body?.error}`);
      }
    }
    say('relay', 'night-3 四个突发已受理（g→rB 与 rB→a2 各两片段）');

    // 空口时钟推进到 42200：intro 两跳与 path 上游跳已 sent；rB→a2 的 path 末跳在途。
    handles.relayBench.control('clock 42200');
    let polled = await pollRelay(handles.relayClient, service.ledger);
    const sentAt42200 = polled.events.filter((e) => e.status === 'sent').map((e) => e.id);
    check('时钟推进后 intro 末跳与 path 上游跳取得 sent 事实',
      sentAt42200.includes('night-3-intro-h1-rB-a2') && sentAt42200.includes('night-3-path-h0-gateway-rB'),
      sentAt42200.join(','));

    // intro 末跳已 sent -> 落 a2（乱序分块 + flush + GET 摘要核验；此时 a2 仍 boot4）。
    const introEv = await landRangePart({
      client: handles.rangeClients.get('a2'), ledger: service.ledger, node: 'a2', slot: 2, program: n3,
      partName: 'intro', chunkSize: 1024, flush: true, shuffle: true, atMs: 42200,
    });
    check('night-3 intro 稀疏范围写入 a2 并摘要核验、请求掉电保留（boot4）',
      introEv.complete === true && introEv.persistent === true && introEv.boot === 4);

    // 故障 F2：rB→a2 掉线，中断在途 path 末跳；现场 edge 回报同步，随后恢复。
    await inject({ arrival: 24, device: 'rB', kind: 'edge', data: { from: 'rB', to: 'a2', usable: false, atMs: 42200 } });
    service.ledger.recordFault({ atMs: 42200, kind: 'relay-link-drop', key: 'rB→a2', burst: 'night-3-path-h1-rB-a2' });
    handles.relayBench.control('drop rB a2');
    await inject({ arrival: 25, device: 'rB', kind: 'edge', data: { from: 'rB', to: 'a2', usable: true, atMs: 42300 } });
    handles.relayBench.control('restore rB a2');
    polled = await pollRelay(handles.relayClient, service.ledger);
    const interrupted = polled.events.find((e) => e.id === 'night-3-path-h1-rB-a2' && e.status === 'interrupted');
    check('rB→a2 掉线使在途 path 突发取得 interrupted（旧 id 不被当作已发）', Boolean(interrupted));

    // 恢复后用新突发编号补传迁移字节：42300 起 12685ms，54985 ≤ 窗口 56000。
    const pathPart = n3.parts.get('path');
    const pathDur = Math.ceil((pathPart.size * 1000) / 190);
    const retryBurst = {
      id: 'night-3-path-rB-a2-retry1', key: 'rB→a2', from: 'rB', to: 'a2', offset: 0,
      startMs: 42300, endMs: 42300 + pathDur, durationMs: pathDur,
      bytes: pathPart.size, digest: pathPart.sha256, partName: 'path',
    };
    const retryPost = await postBurstWithBytes(handles.relayClient, retryBurst, pathPart.bytes, service.ledger.relayEpoch);
    check('恢复后新编号补传突发被中继受理', retryPost.status === 202, `${retryPost.status} ${retryPost.body?.error ?? ''}`);
    handles.relayBench.control('clock 55000');
    polled = await pollRelay(handles.relayClient, service.ledger);
    const retrySent = polled.events.some((e) => e.id === retryBurst.id && e.status === 'sent');
    check('迁移的 path 字节在链路确认 sent（结束 54985 ≤ 56000 窗口）', retrySent);

    const pathEv = await landRangePart({
      client: handles.rangeClients.get('a2'), ledger: service.ledger, node: 'a2', slot: 2, program: n3,
      partName: 'path', chunkSize: 900, flush: true, shuffle: false, atMs: 55000,
    });
    check('night-3 path 落灯核验，a2 boot4 上 night-3 完整且已请求持久',
      pathEv.complete === true && pathEv.persistent === true);

    // ---- 6. 故障 F1：a2 短时断电（boot4→5）；已 flush 的 guide-1/night-3 留存 --
    service.ledger.recordFault({ atMs: 55100, kind: 'lamp-power-loss', node: 'a2', fromBoot: 4, toBoot: 5 });
    handles.a2Bench.control('restart');
    await sleep(30);
    const afterPower = await service.assess();
    check('断电后核验无错误', afterPower.errors.length === 0, JSON.stringify(afterPower.errors));
    check('a2 重启后当前周期变为 boot5', service.ledger.currentBoot('a2') === 5);
    const a2N3AfterPower = nodeProgramReadiness(service.ledger, site, 'a2', 'night-3');
    const a2GuideAfterPower = nodeProgramReadiness(service.ledger, site, 'a2', 'guide-1');
    check('night-3 与 guide-1 因 X-Flush 持久化在断电后仍完整可核验（boot5）',
      a2N3AfterPower.ready === true && a2N3AfterPower.boot === 5 &&
      a2GuideAfterPower.ready === true && a2GuideAfterPower.boot === 5,
      `n3boot=${a2N3AfterPower.boot} guideBoot=${a2GuideAfterPower.boot}`);
    // a2 新周期时钟锚点（换算 boot5 本地开播时刻）。
    await inject({ arrival: 23, device: 'a2', kind: 'sync', data: { node: 'a2', boot: 5, localMs: 500, siteMs: 55100, toleranceMs: 40 } });

    // ---- 7. 故障 F3：中继重启换 epoch；旧周期事实仍可查 -------------------------
    service.ledger.recordFault({ atMs: 55150, kind: 'relay-restart' });
    handles.relayBench.control('restart');
    const fullStatus = await handles.relayClient.status(0);
    service.ledger.recordRelayStatus(fullStatus);
    check('中继重启后 epoch=2，旧周期 sent/interrupted 事实仍可查询且 originEpoch=1',
      fullStatus.epoch === 2 &&
      fullStatus.events.some((e) => e.id === 'night-3-intro-h1-rB-a2' && e.status === 'sent' && e.originEpoch === 1) &&
      fullStatus.events.some((e) => e.id === 'night-3-path-h1-rB-a2' && e.status === 'interrupted'),
      `epoch=${fullStatus.epoch}`);
    check('台账中继周期已切换为 2', service.ledger.relayEpoch === 2);

    // ---- 8. 来件 #3（atMs=40100 换路请求）按其业务时刻裁定并存档 ---------------
    rr3 = evaluateRouteRequest({
      contract, catalog: site, ledger: service.ledger, clockModel: service.clockModel, nowMs: 40100, req: requests[2],
    });
    service.ledger.requests.push(requests[2]);
    service.ledger.recordDecision({ kind: 'route-request', atMs: 40100, request: requests[2], decision: rr3 });
    check('40100 的 night-2→a2 提议路由在 rB→a2 剩余窗口不可行（path 结束 59732>56000）',
      rr3.accepted === false && rr3.failures?.some((f) => f.reason === 'WINDOW_CAPACITY'),
      rr3.failures?.[0]?.detail ?? '');
    check('服务同时给出已认可 west 小范围承诺 55200 与回退能力',
      rr3.committedStartMs === 55200 && rr3.canReturnToPrevious === true);
    say('request', '换路来件裁定：a2 当前周期无 night-2 且 rB 窗口容量不足；维持 night-2=west(b1)@55200，night-3=east@57000');

    // ---- 9. 开播：cue 提前 ≥180ms；设备 armed/play 回报；组偏差核验 ------------
    service.setClock(55000, { reason: '临近 night-2 开播（值班台时钟）' });
    const cueN2 = service.sendCue({ node: 'b1', program: 'night-2', scheduledMs: 55200, latestEndMs: 62800, boot: 4 });
    check('night-2 cue 经网关通道发出且提前 200ms（≥180）', cueN2.delivered === true && 55200 - service.clock.nowMs === 200);
    await inject({ arrival: 26, device: 'b1', kind: 'cue', data: { node: 'b1', boot: 4, program: 'night-2', scheduledMs: 55200, latestEndMs: 62800, status: 'armed' } });
    // b1 锚点 local12000@site40000；实际开播 site≈55230 -> 本地 27230。
    await inject({ arrival: 27, device: 'b1', kind: 'play', data: { node: 'b1', boot: 4, program: 'night-2', sinceMs: 27230 } });

    service.setClock(56800, { reason: '临近 night-3 开播（east 组）' });
    const cueA1 = service.sendCue({ node: 'a1', program: 'night-3', scheduledMs: 57000, latestEndMs: 69100, boot: 4 });
    const cueA2 = service.sendCue({ node: 'a2', program: 'night-3', scheduledMs: 57000, latestEndMs: 69100, boot: 5 });
    check('east 两灯 cue 均在收齐核验后发出（a2 使用断电后的新 boot5）', cueA1.delivered && cueA2.delivered);
    await inject({ arrival: 28, device: 'a1', kind: 'cue', data: { node: 'a1', boot: 4, program: 'night-3', scheduledMs: 57000, latestEndMs: 69100, status: 'armed' } });
    await inject({ arrival: 29, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 5, program: 'night-3', scheduledMs: 57000, latestEndMs: 69100, status: 'armed' } });
    // 实际生效抖动：a1 site≈57010（锚点 local1089@site8100 -> local 49999）；
    // a2 boot5 site≈56990（锚点 local500@site55100 -> local 2390）。
    await inject({ arrival: 30, device: 'a1', kind: 'play', data: { node: 'a1', boot: 4, program: 'night-3', sinceMs: 49999 } });
    await inject({ arrival: 31, device: 'a2', kind: 'play', data: { node: 'a2', boot: 5, program: 'night-3', sinceMs: 2390 } });
    syncEast = service.checkSectionSync('east');
    check('east 组 night-3 实际开播偏差在合同 140ms 内且按不确定区间可保证',
      syncEast.guaranteedWithin === true && syncEast.nominalGapMs <= 140,
      `nominal=${syncEast.nominalGapMs} worst=${syncEast.worstCaseGapMs}`);

    // ---- 10. 结束回报释放存位；回到上一轮 guide-1 -----------------------------
    service.setClock(63000, { reason: 'night-2 时长 7600ms 结束' });
    await inject({ arrival: 32, device: 'b1', kind: 'cue', data: { node: 'b1', boot: 4, program: 'night-2', scheduledMs: 55200, latestEndMs: 62800, status: 'ended' } });
    service.setClock(69200, { reason: 'night-3 时长 12100ms 结束' });
    await inject({ arrival: 33, device: 'a1', kind: 'cue', data: { node: 'a1', boot: 4, program: 'night-3', scheduledMs: 57000, latestEndMs: 69100, status: 'ended' } });
    await inject({ arrival: 34, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 5, program: 'night-3', scheduledMs: 57000, latestEndMs: 69100, status: 'ended' } });
    check('三笔新节目 cue 均收到结束回报，相关存位全部解绑',
      !service.ledger.pinnedSlots().has('b1:2') && !service.ledger.pinnedSlots().has('a1:3') && !service.ledger.pinnedSlots().has('a2:2'));

    service.setClock(69400, { reason: '回到上一轮导向 guide-1' });
    for (const [node, boot] of [['a1', 4], ['a2', 5], ['b1', 4]]) {
      const back = service.sendCue({ node, program: 'guide-1', scheduledMs: 69600, boot });
      check(`${node} 回退 guide-1 的持久存位可用且 cue 已发`, back.delivered === true);
    }
    await inject({ arrival: 35, device: 'a1', kind: 'cue', data: { node: 'a1', boot: 4, program: 'guide-1', scheduledMs: 69600, status: 'armed' } });
    await inject({ arrival: 36, device: 'a2', kind: 'cue', data: { node: 'a2', boot: 5, program: 'guide-1', scheduledMs: 69600, status: 'armed' } });
    await inject({ arrival: 37, device: 'b1', kind: 'cue', data: { node: 'b1', boot: 4, program: 'guide-1', scheduledMs: 69600, status: 'armed' } });
    await inject({ arrival: 38, device: 'a1', kind: 'play', data: { node: 'a1', boot: 4, program: 'guide-1', sinceMs: 62594 } });
    await inject({ arrival: 39, device: 'a2', kind: 'play', data: { node: 'a2', boot: 5, program: 'guide-1', sinceMs: 15000 } });
    await inject({ arrival: 40, device: 'b1', kind: 'play', data: { node: 'b1', boot: 4, program: 'guide-1', sinceMs: 41600 } });
    syncGuideEast = service.checkSectionSync('east');
    check('回退 guide-1 后 east 组偏差仍在允许范围内', syncGuideEast.nominalWithin === true,
      `nominal=${syncGuideEast.nominalGapMs} worst=${syncGuideEast.worstCaseGapMs}`);

    finalPlan = service.plan(decisions);
    finalSnapshot = service.snapshot();
    say('done', `整晚模拟完成：${checks.filter((c) => c.ok).length}/${checks.length} 项检查通过`);
  } catch (error) {
    scenarioError = error;
    say('error', error.message, { stack: error.stack });
    if (verbose) console.error(error);
  }

  const ok = checks.every((c) => c.ok) && !scenarioError;
  return {
    ok,
    checks,
    trace,
    plan,
    finalPlan,
    syncEast,
    syncGuideEast,
    rr3,
    finalSnapshot,
    error: scenarioError ? { message: scenarioError.message, stack: scenarioError.stack } : null,
    handles,
  };
}

export async function closeNight(handles) {
  if (!handles) return;
  handles.feedClient?.close();
  const closes = [
    handles.feed?.server ? new Promise((resolve) => handles.feed.server.close(resolve)) : null,
    handles.a1Bench?.server ? new Promise((resolve) => handles.a1Bench.server.close(resolve)) : null,
    handles.a2Bench?.server ? new Promise((resolve) => handles.a2Bench.server.close(resolve)) : null,
    handles.b1Bench?.server ? new Promise((resolve) => handles.b1Bench.server.close(resolve)) : null,
    handles.relayBench?.server ? new Promise((resolve) => handles.relayBench.server.close(resolve)) : null,
  ].filter(Boolean);
  await Promise.all(closes);
}
