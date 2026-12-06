// 中继拓扑、路径枚举与空口排程。
//
// 排程规则与 tools/relay-link.mjs 台架完全一致：
//  - 突发结束毫秒 = 起点 + ceil(字节数 * 1000 / 链路 bytesPerSec)；
//  - 必须落在链路 windowMs（前闭后开语义按台架实现：start >= window[0]，end <= window[1]）；
//  - 同一链路、以及 contract.sharedTransmitters 中同一发射机组上的突发，
//    时间区间不得相交（端点相接允许）；
// 因此共用发射机的两条链路不能按各自额定速率并行估算容量，必须串行排队。

export const edgeKey = (from, to) => `${from}→${to}`;

export function buildEdgeIndex(contract) {
  const byKey = new Map();
  for (const edge of contract.edges) byKey.set(edgeKey(edge.from, edge.to), edge);
  const groupOfKey = new Map();
  (contract.sharedTransmitters ?? []).forEach((group, groupIndex) => {
    for (const key of group) groupOfKey.set(key, groupIndex);
  });
  return { byKey, groupOfKey };
}

export function burstDurationMs(edge, bytes) {
  return Math.ceil((Number(bytes) * 1000) / edge.bytesPerSec);
}

/**
 * 枚举 from -> to 的所有简单路径（含直连），受现场 edge 状态与台架掉线集合约束。
 * edgeState: Map<key, {usable:boolean, atMs?:number}>（来自 NDJSON edge 回报）。
 * disabledLive: Set<key>（中继台架 drop 后的当前掉线链路）。
 */
export function findRoutes(contract, from, to, { edgeState = new Map(), disabledLive = new Set(), maxHops = 3 } = {}) {
  const { byKey } = buildEdgeIndex(contract);
  const adjacency = new Map();
  for (const edge of contract.edges) {
    const key = edgeKey(edge.from, edge.to);
    const state = edgeState.get(key);
    const usable = state ? state.usable !== false : true;
    if (!usable || disabledLive.has(key)) continue;
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, []);
    adjacency.get(edge.from).push({ edge, key });
  }
  const routes = [];
  const walk = (node, path, keys, seen) => {
    if (node === to) {
      routes.push({ nodes: [...path], keys: [...keys] });
      return;
    }
    if (path.length - 1 >= maxHops) return;
    for (const { edge, key } of adjacency.get(node) ?? []) {
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      path.push(edge.to);
      keys.push(key);
      walk(edge.to, path, keys, seen);
      path.pop();
      keys.pop();
      seen.delete(edge.to);
    }
  };
  walk(from, [from], [], new Set([from]));
  return routes;
}

/**
 * 贪心排程一组突发需求。每个需求：
 *   { id, key, bytes, digest?, offset?, startEarliest? }
 * 返回 { bursts, failures }；burst 带绝对 startMs/endMs 与占用资源。
 * 同一资源（链路或共用发射机组）按需求顺序串行放置。
 */
export function scheduleBursts(contract, demands, { earliestMs = 0, nowMs = earliestMs } = {}) {
  const { byKey, groupOfKey } = buildEdgeIndex(contract);
  const busyUntil = new Map(); // 资源 id -> 该资源上一个突发的结束时刻
  const bursts = [];
  const failures = [];

  for (const demand of demands) {
    const edge = byKey.get(demand.key);
    if (!edge) {
      failures.push({ ...demand, reason: 'UNKNOWN_LINK', detail: `合同中没有链路 ${demand.key}` });
      continue;
    }
    const group = groupOfKey.get(demand.key);
    const resource = group === undefined ? `link:${demand.key}` : `tx-group:${group}`;
    const resourceFree = busyUntil.get(resource) ?? -Infinity;
    const earliest = Math.max(nowMs, earliestMs, edge.windowMs[0], demand.startEarliest ?? 0, resourceFree);
    const duration = burstDurationMs(edge, demand.bytes);
    const end = earliest + duration;
    if (end > edge.windowMs[1]) {
      const capacityBytes = Math.floor(((edge.windowMs[1] - Math.max(nowMs, edge.windowMs[0])) * edge.bytesPerSec) / 1000);
      failures.push({
        id: demand.id,
        key: demand.key,
        bytes: demand.bytes,
        durationMs: duration,
        earliestStart: earliest,
        endMs: end,
        windowMs: edge.windowMs,
        reason: 'WINDOW_CAPACITY',
        detail: `${demand.key} 需 ${duration}ms（${demand.bytes}B@${edge.bytesPerSec}B/s），最早 ${earliest} 开始将在 ${end} 结束，超出窗口 ${edge.windowMs[1]}；窗口剩余额定容量约 ${capacityBytes}B`,
      });
      continue;
    }
    const burst = {
      ...demand,
      key: demand.key,
      from: edgeKeyParts(demand.key).from,
      to: edgeKeyParts(demand.key).to,
      startMs: earliest,
      endMs: end,
      durationMs: duration,
      resource,
      group: group ?? null,
      rateBps: edge.bytesPerSec,
      windowMs: [...edge.windowMs],
    };
    bursts.push(burst);
    busyUntil.set(resource, end);
  }
  return { bursts, failures };
}

function edgeKeyParts(key) {
  const [from, to] = key.split('→');
  return { from, to };
}

/**
 * 为一个节目沿指定路由生成“每片段 × 每跳”的突发需求并排程。
 * partNames 顺序即节目片段顺序；每跳携带完整片段（单片 ≤8192，小于中继突发上限）。
 */
export function scheduleRouteTransfer(contract, route, program, { partNames = ['intro', 'path'], earliestMs = 0 } = {}) {
  const demands = [];
  for (const partName of partNames) {
    const part = program.parts.get(partName);
    route.keys.forEach((key, hopIndex) => {
      const { from, to } = edgeKeyParts(key);
      demands.push({
        id: `${program.id}-${partName}-h${hopIndex}-${from}-${to}`,
        key,
        bytes: part.size,
        digest: part.sha256,
        offset: 0,
        partName,
        hopIndex,
        routeNodes: route.nodes,
      });
    });
  }
  return scheduleBursts(contract, demands, { earliestMs });
}

/** 估算一条路由把指定节目（缺哪些片段）送达目标灯的排程结果摘要。 */
export function evaluateRoute(contract, route, program, missingParts, { earliestMs = 0 } = {}) {
  const { bursts, failures } = scheduleRouteTransfer(contract, route, program, {
    partNames: missingParts,
    earliestMs,
  });
  const lastHopKeys = new Set(route.keys.slice(-1));
  const lastHopBursts = bursts.filter((b) => lastHopKeys.has(b.key) && route.keys[route.keys.length - 1] === b.key);
  const finishMs = lastHopBursts.reduce((m, b) => Math.max(m, b.endMs), earliestMs);
  const totalAirMs = bursts.reduce((sum, b) => sum + b.durationMs, 0);
  return {
    route,
    feasible: failures.length === 0,
    bursts,
    failures,
    finishMs,
    totalAirMs,
    lastHopKey: route.keys[route.keys.length - 1],
  };
}

/**
 * 电池可联系时段约束：节点最新 service 回报的 awakeThroughMs 限制其作为
 * 发送方的突发结束时刻。返回对排程的额外截止约束（按 key 的 from 节点）。
 */
export function batteryDeadlines(contract, serviceByNode) {
  const deadlines = new Map(); // key -> min(awakeThrough of sender)
  for (const edge of contract.edges) {
    const svc = serviceByNode.get(edge.from);
    if (svc && Number.isFinite(svc.awakeThroughMs)) {
      deadlines.set(edgeKey(edge.from, edge.to), svc.awakeThroughMs);
    }
  }
  return deadlines;
}

/** 把电池截止并入排程：对受约束突发做二次窗口检查（返回新的 failures）。 */
export function applyBatteryConstraints(scheduled, contract, serviceByNode) {
  const deadlines = batteryDeadlines(contract, serviceByNode);
  const failures = [];
  for (const burst of scheduled.bursts) {
    const deadline = deadlines.get(burst.key);
    if (deadline !== undefined && burst.endMs > deadline) {
      failures.push({
        id: burst.id,
        key: burst.key,
        reason: 'BATTERY_AWAKE',
        detail: `发送节点 ${burst.from} 低电/可联系时段只到 ${deadline}ms，突发结束 ${burst.endMs}ms 超出`,
        burst,
      });
    }
  }
  return { bursts: scheduled.bursts.filter((b) => !failures.some((f) => f.id === b.id)), failures: [...scheduled.failures, ...failures] };
}
