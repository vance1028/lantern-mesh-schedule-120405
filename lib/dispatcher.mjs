// 下发执行器：把规划好的突发排程真正投到中继台架，轮询 sent/interrupted 事实，
// 并在最后一跳 sent 之后把字节落到对应灯端（旧灯二进制追加 / 新灯稀疏 HTTP）。
//
// 三个阶段严格分开取证：
//   1) 中继受理/空口事实（relay POST + status 轮询）——只代表跳段已发；
//   2) 灯端字节确认（offset 回复端点 / range GET ranges+digest）——才代表片段到灯；
//   3) cue/play（经网关 NDJSON）——才代表开播承诺与实际生效。
// 任一步失败都抛出/返回带证据的结果，由上层决定重试、换路或缩小发布范围。

import { programImage } from './catalog.mjs';
import { scheduleRouteTransfer } from './routing.mjs';

export class DeliveryError extends Error {
  constructor(message, { stage, evidence } = {}) {
    super(message);
    this.name = 'DeliveryError';
    this.stage = stage;
    this.evidence = evidence;
  }
}

/**
 * 发送带字节正文的突发。排程对象来自 planner/routing（只含长度），
 * 调用方按节目片段取正文传入。受理/发送事实以 relay status 轮询为准入台账。
 */
export async function postBurstWithBytes(relayClient, burst, bytes, epoch) {
  return relayClient.postBurst({
    id: burst.id,
    from: burst.from,
    to: burst.to,
    offset: burst.offset ?? 0,
    startMs: burst.startMs,
    epoch,
    bytes,
    digest: burst.digest,
  });
}

/** 轮询中继增量事件并入台账，返回本轮新事件。 */
export async function pollRelay(relayClient, ledger) {
  const before = ledger.relayCursor;
  const { status, events, cursor } = await relayClient.pollAfter(before);
  ledger.recordRelayStatus(status);
  return { events, cursor, status };
}

/** 调用中继台架的时钟控制（进程内模拟持有工厂 control；独立部署由值班员操作台架）。 */
export function driveRelayClock(relayHandle, ms) {
  if (!relayHandle) return false;
  relayHandle.control(`clock ${Math.floor(ms)}`);
  return true;
}

/**
 * 把节目落到旧灯（offset）存位：整段拼接字节按 ≤504 分帧追加，
 * 以设备回复端点为准；随后逐片段登记带摘要的核验证据。
 */
export async function landProgramOffset({ client, ledger, node, slot, program, atMs = null }) {
  const image = programImage(program);
  const result = await client.writeStream(slot, image);
  let cursor = 0;
  const partEvidence = [];
  for (const part of program.parts.values()) {
    const start = cursor;
    cursor += part.size;
    const endpoint = cursor;
    const complete = result.endpoint >= cursor;
    const ev = {
      node,
      slot: Number(slot),
      program: program.id,
      partName: part.name,
      part: part.name,
      sha256: part.sha256,
      size: part.size,
      endpoint,
      ranges: null,
      complete,
      state: complete ? 'verified' : 'partial',
      boot: result.boot,
      persistent: null, // offset 灯协议不报告持久位；持久化以现场 store 回报/persistent 字段为准
      source: 'offset-write-reply',
      atMs,
      detail: { streamEndpoint: result.endpoint, frames: result.frames.length, localMs: result.localMs, imageStart: start },
    };
    ledger.recordLampEvidence(ev);
    partEvidence.push(ev);
  }
  ledger.recordLampEvidence({
    node, slot: Number(slot), program: program.id, boot: result.boot,
    complete: result.endpoint === image.length, state: result.endpoint === image.length ? 'verified' : 'partial',
    source: 'offset-write-stream', detail: { endpoint: result.endpoint, imageBytes: image.length, frames: result.frames }, atMs,
  });
  return { kind: 'offset', boot: result.boot, endpoint: result.endpoint, imageBytes: image.length, frames: result.frames, parts: partEvidence };
}

/**
 * 把单个片段落到新灯（ranges）存位：稀疏分块 PUT（可乱序），
 * 完整且摘要相符后带 X-Flush 请求掉电保留；以 GET 读回为准登记证据。
 */
export async function landRangePart({ client, ledger, node, slot, program, partName, chunkSize = 1024, flush = true, shuffle = false, atMs = null } = {}) {
  const part = program.parts.get(partName);
  if (!part) throw new DeliveryError(`节目 ${program.id} 没有片段 ${partName}`, { stage: 'lamp' });
  const outcome = await client.putFragment(slot, part, { chunkSize, flush, shuffle, verify: true });
  const rb = outcome.readback ?? {};
  const complete = rb.digest === part.sha256;
  const ev = {
    node,
    slot: Number(slot),
    program: program.id,
    partName: part.name,
    part: part.name,
    sha256: part.sha256,
    size: part.size,
    ranges: rb.ranges ?? null,
    digest: rb.digest ?? null,
    persistent: rb.persistent ?? false,
    complete,
    state: complete ? 'verified' : 'partial',
    boot: rb.boot,
    source: 'range-http-readback',
    atMs,
    detail: { writes: outcome.writes.length },
  };
  ledger.recordLampEvidence(ev);
  if (!complete) {
    throw new DeliveryError(`新灯 ${node} 片段 ${part.name} 读回摘要不符`, { stage: 'lamp-verify', evidence: ev });
  }
  return ev;
}

/**
 * 把节目全部片段落到新灯（ranges）存位。
 */
export async function landProgramRanges({ client, ledger, node, slot, program, options = {} }) {
  const landed = [];
  for (const partName of program.parts.keys()) {
    landed.push(await landRangePart({ client, ledger, node, slot, program, partName, ...options }));
  }
  return { kind: 'ranges', slot: Number(slot), parts: landed, boot: landed[0]?.boot ?? null, persistent: landed.every((p) => p.persistent) };
}

/**
 * 高层一键下发（无故障注入的干净路径，供 HTTP API/CLI/测试使用）：
 * 排程 -> 逐跳 POST 真实字节 -> 推进中继时钟使突发 sent -> 轮询取证
 * -> 最后一跳后落灯并核验。driveClock 由调用方提供（进程内台架 control）；
 * 不提供时假定调用方会自行推进台架时钟。
 */
export async function deliverProgram({
  contract,
  catalog,
  ledger,
  relayClient,
  relayHandle = null,
  lampClients, // { offset: Map<node,client>, ranges: Map<node,client> }
  programId,
  node,
  slot,
  route, // ['gateway','rB','a2']
  earliestMs = 0,
  flush = true,
  chunkSize = 1024,
  shuffle = false,
  driveClock = true,
  onEvent = null,
}) {
  const program = catalog.programs.get(programId) ?? catalog.extraPrograms?.get(programId);
  if (!program) throw new DeliveryError(`未知节目 ${programId}`, { stage: 'plan' });
  const routeObj = { nodes: route, keys: route.slice(1).map((n, i) => `${route[i]}→${n}`) };
  const { bursts, failures } = scheduleRouteTransfer(contract, routeObj, program, { earliestMs });
  if (failures.length) {
    throw new DeliveryError(`排程不可行：${failures[0].detail}`, { stage: 'plan', evidence: failures });
  }
  const epoch = ledger.relayEpoch;
  const bytesByPart = new Map([...program.parts.values()].map((p) => [p.name, p.bytes]));
  for (const burst of bursts) {
    const bytes = bytesByPart.get(burst.partName);
    const submitted = await postBurstWithBytes(relayClient, burst, bytes, epoch);
    onEvent?.({ phase: 'accepted', burst, submitted });
    if (submitted.status !== 202 && submitted.status !== 200) {
      throw new DeliveryError(`中继受理失败 ${burst.id} status=${submitted.status} ${submitted.body?.error ?? ''}`, { stage: 'relay-post', evidence: submitted });
    }
  }
  if (driveClock && relayHandle) {
    const maxEnd = bursts.reduce((m, b) => Math.max(m, b.endMs), earliestMs);
    driveRelayClock(relayHandle, maxEnd);
  }
  const polled = await pollRelay(relayClient, ledger);
  onEvent?.({ phase: 'polled', events: polled.events });
  const interrupted = polled.events.filter((e) => e.status === 'interrupted');
  if (interrupted.length) {
    throw new DeliveryError(`中继突发被中断：${interrupted.map((e) => e.id).join(',')}`, { stage: 'relay-air', evidence: interrupted });
  }
  const format = contract.nodes[node]?.format;
  let landed;
  if (format === 'offset') {
    const client = lampClients.offset.get(node);
    if (!client) throw new DeliveryError(`缺少旧灯 ${node} 的协议客户端`, { stage: 'lamp' });
    landed = await landProgramOffset({ client, ledger, node, slot, program });
  } else {
    const client = lampClients.ranges.get(node);
    if (!client) throw new DeliveryError(`缺少新灯 ${node} 的 HTTP 客户端`, { stage: 'lamp' });
    landed = await landProgramRanges({ client, ledger, node, slot, program, options: { chunkSize, flush, shuffle } });
  }
  return { programId, node, slot, route, bursts, polledEvents: polled.events, landed };
}
