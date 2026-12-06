// 节目规划器：把“已确认时段承诺 + 当前台账证据 + 台架链路/电池/存位约束”
// 变成值班员可执行的发布选项。每个选项给出：可发布范围、承诺开始时间、
// 开播指令送达时刻（提前 ≥180ms）、逐节点就绪证据、路径排程、
// 以及是否仍能回到上一轮导向（持久化的旧版本存位）。
//
// 规划器只做裁定与计算，不直接接触台架；执行在 dispatcher/desk-service。

import { findRoutes, evaluateRoute, scheduleBursts, applyBatteryConstraints } from './routing.mjs';

const CUE_LEAD_MS = 180; // 节目控制消息必须开播前至少 180ms 送达

function sectionNodes(contract, sectionNames) {
  const nodes = [];
  for (const name of sectionNames) {
    for (const node of contract.sections[name] ?? []) if (!nodes.includes(node)) nodes.push(node);
  }
  return nodes;
}

/** 单个节点上某节目片段的就绪度（结合资料摘要与当前启动周期）。 */
export function nodeProgramReadiness(ledger, catalog, node, programId) {
  const program = catalog.programs.get(programId) ?? catalog.extraPrograms?.get(programId);
  const expectedParts = program ? [...program.parts.keys()] : ['intro', 'path'];
  const po = ledger.programOnNode(node, programId, { expectedParts });
  const currentBoot = ledger.currentBoot(node);
  const parts = po.parts.map((p) => {
    const catalogPart = program?.parts.get(p.name);
    const observedDigest = p.sha256 ?? p.digest ?? null;
    const digestMatches = catalogPart ? observedDigest === catalogPart.sha256 : observedDigest != null;
    const inCurrentBoot = p.boot == null || currentBoot == null || p.boot === currentBoot;
    const protocolConfirmed = p.verified === true;
    let ready = Boolean(p.complete && digestMatches && inCurrentBoot && protocolConfirmed);
    let reused = false;
    let reusedFrom = null;
    // 节目修订：未替换片段摘要不变；若同一节点当前周期已按该摘要核验过
    // （无论当时挂在哪个节目/存位条目下），即可沿用，不再重复下发。
    if (!ready && catalogPart) {
      const hit = ledger.findVerifiedDigest(node, catalogPart.sha256, { currentBoot });
      if (hit) {
        ready = true;
        reused = true;
        reusedFrom = hit;
      }
    }
    return { ...p, observedDigest, catalogSha: catalogPart?.sha256 ?? null, digestMatches, inCurrentBoot, ready, reused, reusedFrom };
  });
  const readyParts = parts.filter((p) => p.ready).map((p) => p.name);
  const missingParts = parts.filter((p) => !p.ready).map((p) => p.name);
  return {
    node,
    program: programId,
    slot: po.slot,
    boot: po.boot,
    currentBoot,
    bootMatchesCurrent: po.bootMatchesCurrent,
    persistent: po.persistent,
    parts,
    readyParts,
    missingParts,
    ready: missingParts.length === 0 && parts.length === expectedParts.length,
    hasAnyEvidence: po.present,
  };
}

/** 上一轮导向回退能力：节点当前正在播的版本是否有持久存位可回。 */
export function rollbackInfo(ledger, catalog, node) {
  const play = ledger.latestPlay(node);
  const currentProgram = play?.data?.program ?? 'guide-1';
  const boot = play?.data?.boot ?? ledger.currentBoot(node);
  const po = ledger.programOnNode(node, currentProgram, { expectedParts: ['intro', 'path'] });
  const persistentEntry = po.allMatches?.some((m) => m.persistent) || po.persistent;
  return {
    node,
    previousProgram: currentProgram,
    boot,
    slot: po.slot,
    persistent: Boolean(persistentEntry),
    available: Boolean(persistentEntry && po.complete),
  };
}

function chooseStart(windowStart, windowEnd, earliestDeliveryFinishMs, desiredStartMs) {
  const hardEarliest = Math.max(windowStart, earliestDeliveryFinishMs + CUE_LEAD_MS);
  if (desiredStartMs != null) {
    if (desiredStartMs < windowStart || desiredStartMs > windowEnd) {
      return { startMs: null, reason: `指定开始 ${desiredStartMs} 不在确认窗口 [${windowStart},${windowEnd}]` };
    }
    if (desiredStartMs < hardEarliest) {
      return { startMs: null, reason: `指定开始 ${desiredStartMs} 早于送达+开播提前量要求 ${hardEarliest}` };
    }
    return { startMs: desiredStartMs, cueSendMs: desiredStartMs - CUE_LEAD_MS };
  }
  if (hardEarliest > windowEnd) {
    return { startMs: null, reason: `即使立即补传，最早可开播 ${hardEarliest} 也晚于确认最晚 ${windowEnd}` };
  }
  // 取窗口内最早的整十毫秒，给时钟核验与指令送达留余量。
  const startMs = Math.ceil(hardEarliest / 10) * 10;
  return { startMs: Math.min(startMs, windowEnd), cueSendMs: Math.min(startMs, windowEnd) - CUE_LEAD_MS };
}

/**
 * 生成整场夜的发布计划。
 * @param {object} ctx
 * @param {object} ctx.contract contract.json
 * @param {object} ctx.catalog loadSite() 结果（可含 extraPrograms 修订）
 * @param {import('./ledger.mjs').Ledger} ctx.ledger
 * @param {import('./clock.mjs').ClockModel} ctx.clockModel
 * @param {number} ctx.nowMs 当前现场时钟
 * @param {Array} [ctx.requests] desk-requests 来件
 * @param {object} [ctx.decisions] 值班员已做的范围/开始决定 { [program]: {scope:[...sectionNames], startMs} }
 */
export function buildPlan({ contract, catalog, ledger, clockModel, nowMs, requests = [], decisions = {} }) {
  const edgeState = ledger.edgeState;
  const disabledLive = ledger.relayDisabled;
  const serviceByNode = new Map();
  for (const row of ledger.rows) {
    if (row.kind === 'service' && row.data?.node) serviceByNode.set(row.data.node, row.data);
  }
  const pinned = ledger.pinnedSlots({ atMs: nowMs });

  const commitments = requests
    .filter((r) => r.earliestMs != null && r.latestMs != null)
    .map((r) => ({ ...r, status: 'confirmed', cueLeadMs: CUE_LEAD_MS }));
  const routeRequests = requests.filter((r) => r.earliestMs == null && r.proposedRoute);

  const options = [];
  const warnings = [];

  for (const req of commitments) {
    const programId = req.program;
    const program = catalog.programs.get(programId) ?? catalog.extraPrograms?.get(programId);
    if (!program) {
      warnings.push({ code: 'UNKNOWN_PROGRAM', program: programId, detail: '资料目录中没有该节目片段' });
      continue;
    }
    const scopeChoices = req.allowedSections ?? [['east', 'west']];
    const decision = decisions[programId];

    for (const scopeSections of scopeChoices) {
      if (decision && decision.scope && JSON.stringify(decision.scope) !== JSON.stringify(scopeSections)) continue;
      const nodes = sectionNodes(contract, scopeSections);
      const readiness = nodes.map((node) => nodeProgramReadiness(ledger, catalog, node, programId));
      const allReady = readiness.every((r) => r.ready);

      // 为未就绪节点寻找可行路径与排程。
      const deliveries = [];
      const blockers = [];
      let earliestFinish = nowMs;
      for (const r of readiness) {
        if (r.ready) {
          deliveries.push({ node: r.node, status: 'ready', slot: r.slot, missingParts: [] });
          continue;
        }
        const routes = findRoutes(contract, 'gateway', r.node, { edgeState, disabledLive });
        if (routes.length === 0) {
          blockers.push({ code: 'NO_ROUTE', node: r.node, detail: `到 ${r.node} 没有当前可用路径` });
          continue;
        }
        const routeEvals = routes.map((route) => {
          const ev = evaluateRoute(contract, route, program, r.missingParts, { earliestMs: nowMs });
          const constrained = applyBatteryConstraints(ev, contract, serviceByNode);
          return { ...ev, batteryFailures: constrained.failures.filter((f) => f.reason === 'BATTERY_AWAKE') };
        });
        const feasible = routeEvals.filter((e) => e.feasible && e.batteryFailures.length === 0);
        const best = feasible.sort((a, b) => a.finishMs - b.finishMs)[0] ?? routeEvals.sort((a, b) => b.feasible - a.feasible)[0];
        if (best?.feasible && best.batteryFailures.length === 0) {
          earliestFinish = Math.max(earliestFinish, best.finishMs);
          deliveries.push({
            node: r.node,
            status: 'will-deliver',
            slot: r.slot,
            missingParts: r.missingParts,
            route: best.route.nodes,
            schedule: best.bursts.map((b) => ({ id: b.id, key: b.key, startMs: b.startMs, endMs: b.endMs, bytes: b.bytes, durationMs: b.durationMs })),
            finishMs: best.finishMs,
          });
        } else {
          const reason = best?.failures?.[0]?.detail ?? best?.batteryFailures?.[0]?.detail ?? '无可行排程';
          blockers.push({ code: 'DELIVERY_INFEASIBLE', node: r.node, route: best?.route?.nodes, detail: reason, candidates: routeEvals.map((e) => ({ route: e.route.nodes, feasible: e.feasible, failures: e.failures.map((f) => f.reason) })) });
        }
      }

      // 存位竞争：目标节点上需要写入的节目若落在被 pin 的存位上则阻塞。
      for (const r of readiness) {
        if (r.ready || r.slot == null) continue;
        const pinKey = `${r.node}:${r.slot}`;
        if (pinned.has(pinKey)) {
          const pin = pinned.get(pinKey);
          blockers.push({ code: 'SLOT_PINNED', node: r.node, slot: r.slot, detail: `存位被 ${pin.program} 的 ${pin.state} cue 占用，未证实结束/取消前不能转交` });
        }
        const slotCount = contract.nodes[r.node]?.slots;
        if (slotCount && r.slot != null && r.slot > slotCount) {
          blockers.push({ code: 'NO_SUCH_SLOT', node: r.node, slot: r.slot, detail: `合同只登记 ${slotCount} 个存位` });
        }
      }

      const startChoice = chooseStart(req.earliestMs, req.latestMs, earliestFinish, decision?.startMs);
      const feasible = blockers.length === 0 && startChoice.startMs != null;
      const rollback = nodes.map((node) => rollbackInfo(ledger, catalog, node));
      const groupTolerance = contract.syncToleranceMs ?? 140;

      options.push({
        requestProgram: programId,
        requestAtMs: req.atMs ?? null,
        window: { earliestMs: req.earliestMs, latestMs: req.latestMs, lengthMs: req.lengthMs },
        scope: scopeSections,
        scopeLabel: scopeSections.map((s) => contract.sections[s]?.join('+') ?? s).join(' / '),
        nodes,
        feasible,
        startMs: startChoice.startMs,
        cueSendMs: startChoice.cueSendMs,
        cueLeadMs: CUE_LEAD_MS,
        startChoiceReason: startChoice.reason ?? null,
        readiness,
        deliveries,
        blockers,
        rollback,
        canReturnToPrevious: rollback.every((r) => r.available),
        groupToleranceMs: groupTolerance,
        // 若值班员给了决定但该选项不可行，保留决定用于提示。
        officerDecision: decision ?? null,
      });
    }
  }

  // 来件中的换路由请求（如 night-2 经 gateway→rB→a2）单独裁定。
  const routeDecisions = routeRequests.map((req) => evaluateRouteRequest({ contract, catalog, ledger, clockModel, nowMs, req, pinned }));

  const resourceSummary = buildResourceSummary({ contract, ledger, nowMs, pinned });
  const contention = analyzeContention({ contract, catalog, ledger, nowMs, requests });

  return {
    generatedAtMs: nowMs,
    cueLeadMs: CUE_LEAD_MS,
    commitments,
    options,
    routeDecisions,
    contention,
    resourceSummary,
    warnings,
    recommendation: recommend(options, routeDecisions),
  };
}

/** 处理一条“换传输路径”来件：给出可发布范围、承诺时间与回退能力。 */
export function evaluateRouteRequest({ contract, catalog, ledger, nowMs, req, pinned }) {
  const programId = req.program;
  const program = catalog.programs.get(programId) ?? catalog.extraPrograms?.get(programId);
  const proposed = req.proposedRoute ?? [];
  const targetNode = proposed[proposed.length - 1];
  const result = {
    requestAtMs: req.atMs ?? null,
    program: programId,
    proposedRoute: proposed,
    targetNode,
    nowMs,
    accepted: false,
    publishableScopes: [],
    committedStartMs: null,
    canReturnToPrevious: false,
    findings: [],
  };
  if (!program || !targetNode) {
    result.findings.push({ code: 'BAD_REQUEST', detail: '来件缺少节目或目标节点' });
    return result;
  }
  const readiness = nodeProgramReadiness(ledger, catalog, targetNode, programId);
  result.readiness = readiness;
  result.canReturnToPrevious = rollbackInfo(ledger, catalog, targetNode).available;

  // 沿提议路由排程缺失片段。
  const route = { nodes: proposed, keys: proposed.slice(1).map((n, i) => {
    const from = proposed[i];
    return `${from}→${n}`;
  }) };
  const edgeState = ledger.edgeState;
  const knownRoutes = findRoutes(contract, proposed[0] ?? 'gateway', targetNode, { edgeState, disabledLive: ledger.relayDisabled });
  const matchesProposed = knownRoutes.some((r) => JSON.stringify(r.nodes) === JSON.stringify(proposed));
  if (!matchesProposed) {
    result.findings.push({ code: 'ROUTE_NOT_AVAILABLE', detail: `提议路由 ${proposed.join('→')} 与当前可用链路/现场 edge 状态不符` });
  }
  if (readiness.ready) {
    result.accepted = true;
    result.findings.push({ code: 'ALREADY_PRESENT', detail: `${targetNode} 当前周期已有经核验的完整 ${programId}` });
  } else {
    const ev = evaluateRoute(contract, route, program, readiness.missingParts, { earliestMs: nowMs });
    result.schedule = ev.bursts.map((b) => ({ id: b.id, key: b.key, startMs: b.startMs, endMs: b.endMs, bytes: b.bytes }));
    result.failures = ev.failures;
    if (ev.feasible) {
      result.accepted = true;
      result.estimatedFinishMs = ev.finishMs;
      result.findings.push({ code: 'ROUTE_FEASIBLE', detail: `提议路由可在 ${ev.finishMs}ms 前把缺失片段送达 ${targetNode}` });
    } else {
      result.findings.push({ code: 'ROUTE_INFEASIBLE', detail: ev.failures[0]?.detail ?? '提议路由排程失败' });
    }
  }

  // 结合该节目已确认窗口，给出仍可发布的范围。
  const commitment = (ledger.requests ?? []).find((r) => r.program === programId && r.earliestMs != null);
  if (commitment) {
    const scopeChoices = commitment.allowedSections ?? [['east', 'west']];
    for (const sections of scopeChoices) {
      const nodes = sectionNodes(contract, sections);
      const allReady = nodes.every((n) => nodeProgramReadiness(ledger, catalog, n, programId).ready);
      const includesTarget = nodes.includes(targetNode);
      result.publishableScopes.push({
        scope: sections,
        nodes,
        window: [commitment.earliestMs, commitment.latestMs],
        targetReady: includesTarget ? readiness.ready : null,
        currentlyPublishable: allReady || (!includesTarget && nodes.every((n) => nodeProgramReadiness(ledger, catalog, n, programId).ready)),
      });
    }
    // 若目标节点补传赶不上窗口，而某个不含目标的预认可范围已就绪，则给出承诺。
    const fallbackScope = result.publishableScopes.find((s) => s.currentlyPublishable && !s.nodes.includes(targetNode));
    if (!result.accepted && fallbackScope) {
      result.committedStartMs = Math.min(commitment.latestMs, commitment.earliestMs + 100);
      result.findings.push({
        code: 'USE_APPROVED_SMALLER_SCOPE',
        detail: `提议路由本轮赶不上目标 ${targetNode}；可按事先认可范围 ${fallbackScope.scope.join('+')} 于 ${result.committedStartMs}ms 发布`,
      });
    } else if (result.accepted) {
      const needed = Math.max(commitment.earliestMs, (result.estimatedFinishMs ?? nowMs) + CUE_LEAD_MS);
      if (needed <= commitment.latestMs) result.committedStartMs = Math.ceil(needed / 10) * 10;
    }
  }
  return result;
}

/** 两个新节目在同一段共享窗口/发射机上的竞争定量分析。 */
function analyzeContention({ contract, catalog, ledger, nowMs, requests }) {
  const out = [];
  const timed = requests.filter((r) => r.earliestMs != null);
  for (let i = 0; i < timed.length; i += 1) {
    for (let j = i + 1; j < timed.length; j += 1) {
      const a = timed[i];
      const b = timed[j];
      // 典型竞争段：都要经 rB→a2（east 新节目在 a2 的最后存位/窗口）。
      const key = 'rB→a2';
      const programA = catalog.programs.get(a.program);
      const programB = catalog.programs.get(b.program);
      if (!programA || !programB) continue;
      const demandA = [...programA.parts.values()].map((p, idx) => ({ id: `contend-${a.program}-${idx}`, key, bytes: p.size }));
      const demandB = [...programB.parts.values()].map((p, idx) => ({ id: `contend-${b.program}-${idx}`, key, bytes: p.size }));
      const soloA = scheduleBursts(contract, demandA, { earliestMs: nowMs });
      const soloB = scheduleBursts(contract, demandB, { earliestMs: nowMs });
      const joint = scheduleBursts(contract, [...demandA, ...demandB], { earliestMs: nowMs });
      out.push({
        pair: [a.program, b.program],
        sharedLink: key,
        atMs: nowMs,
        solo: {
          [a.program]: { feasible: soloA.failures.length === 0, finishMs: Math.max(...soloA.bursts.map((x) => x.endMs), nowMs), failures: soloA.failures.map((f) => f.reason) },
          [b.program]: { feasible: soloB.failures.length === 0, finishMs: Math.max(...soloB.bursts.map((x) => x.endMs), nowMs), failures: soloB.failures.map((f) => f.reason) },
        },
        jointFeasible: joint.failures.length === 0,
        jointFailures: joint.failures.map((f) => ({ id: f.id, reason: f.reason, detail: f.detail })),
        conclusion: joint.failures.length === 0
          ? '两份节目可在同一窗口内串行发完'
          : '两份节目各自可能通过该窗口，但不能同时发完；必须按确认优先级选择范围/时序或改路径',
      });
    }
  }
  return out;
}

function buildResourceSummary({ contract, ledger, nowMs, pinned }) {
  const nodes = {};
  for (const [node, meta] of Object.entries(contract.nodes)) {
    const nodeSlots = ledger.slotPrograms.get(node);
    const occupied = [];
    if (nodeSlots) {
      for (const [slot, byProgram] of nodeSlots) {
        for (const [program, entry] of byProgram) {
          occupied.push({ slot: Number(slot), program, boot: entry.boot, persistent: entry.persistent, pinned: pinned.has(`${node}:${slot}`) });
        }
      }
    }
    const service = [...ledger.rows].reverse().find((r) => r.kind === 'service' && r.data?.node === node)?.data ?? null;
    const edges = contract.edges.filter((e) => e.from === node || e.to === node).map((e) => {
      const key = `${e.from}→${e.to}`;
      const state = ledger.edgeState.get(key);
      return { key, windowMs: e.windowMs, bytesPerSec: e.bytesPerSec, edgeUsable: state ? state.usable !== false : true, liveDisabled: ledger.relayDisabled.has(key), atMs: state?.atMs ?? null };
    });
    nodes[node] = {
      slotsTotal: meta.slots,
      format: meta.format ?? 'relay/gateway',
      currentBoot: ledger.currentBoot(node),
      occupied,
      freeSlots: Math.max(0, meta.slots - new Set(occupied.map((o) => o.slot)).size),
      pinnedSlots: [...pinned.entries()].filter(([k]) => k.startsWith(`${node}:`)).map(([k, v]) => v),
      service: service ? { battery: service.battery ?? null, awakeThroughMs: service.awakeThroughMs ?? null, syncErrorMs: service.syncErrorMs ?? null } : null,
      edges,
    };
  }
  return { nowMs, nodes, relay: { epoch: ledger.relayEpoch, now: ledger.relayNow, disabled: [...ledger.relayDisabled] } };
}

function recommend(options, routeDecisions) {
  const feasible = options.filter((o) => o.feasible);
  if (feasible.length === 0) {
    return { level: 'blocked', text: '当前证据下没有可按时发布的范围，需要换路径、切预认可小范围或人工介入', options: [] };
  }
  // 优先保留全部节点的大范围；其次按确认窗口紧迫度。
  const ranked = [...feasible].sort((a, b) => {
    const wide = b.nodes.length - a.nodes.length;
    if (wide !== 0) return wide;
    return a.startMs - b.startMs;
  });
  const primary = ranked[0];
  return {
    level: 'ready',
    text: `建议按 ${primary.scopeLabel} 于 ${primary.startMs}ms 发布 ${primary.requestProgram}（指令 ${primary.cueSendMs}ms 前送达）；回退上一轮：${primary.canReturnToPrevious ? '可' : '需先处理存位'}`,
    primary: { program: primary.requestProgram, scope: primary.scope, startMs: primary.startMs, cueSendMs: primary.cueSendMs },
    alternatives: ranked.slice(1).map((o) => ({ program: o.requestProgram, scope: o.scope, startMs: o.startMs, feasible: true })),
    routeRequestsHandled: routeDecisions.length,
  };
}

export { CUE_LEAD_MS };
