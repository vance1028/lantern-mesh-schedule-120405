// 现场证据台账：把 NDJSON 业务回报、灯端协议写回/读回、中继空口事实、
// 值班台指令统一登记，并派生出“某节点某启动周期某节目片段是否确实到过、
// 当前能播哪一版、开播回报落在哪个时钟/周期”的视图。
//
// 关键隔离原则：
//  - 所有证据按 node + boot（启动周期）隔离；旧周期的“完整回执”不能当作
//    当前周期的存储事实（重启可能已丢弃非持久写入）。
//  - 三类事实分开记账：中继跳段 sent（空口已发）、灯端字节确认（写回/读回）、
//    cue/play（承诺开播与实际生效）。三者永不互相替代。
//  - 原始业务字段原样保留（rows），裁定由上层 planner/desk 负责。

let ledgerSeq = 0;

export class Ledger {
  constructor() {
    this.rows = []; // 入站 NDJSON 记录（含 arrival 原始序号）
    this.outbound = []; // 值班台经网关通道发出的指令
    this.hopEvents = []; // 中继 status 事件 + 受理记录
    this.writes = []; // 灯端写入/读回证据
    this.decisions = []; // 值班决策/受理结论
    this.faults = []; // 模拟故障登记
    this.connectionEvents = []; // 网关通道连接状态
    this.requests = []; // desk-requests 来件
    this.clockMarks = []; // 现场时钟推进记录

    this.boot = new Map(); // node -> 当前已知 boot
    this.edgeState = new Map(); // key -> 最新 edge 回报
    this.cues = new Map(); // `${node}|${program}` -> cue 生命周期
    this.plays = [];
    this.storeReports = [];
    // node -> slot -> programId -> { slot, program, boot, persistent, source, parts: Map(partName->fact) }
    this.slotPrograms = new Map();
    this.relayEpoch = 1;
    this.relayNow = 0;
    this.relayDisabled = new Set();
    this.relayCursor = 0;
    this.nowMs = 0;
  }

  setNow(ms) {
    this.nowMs = Math.floor(ms);
    return this.nowMs;
  }

  nextId(prefix) {
    ledgerSeq += 1;
    return `${prefix}-${ledgerSeq}`;
  }

  /** 吸收一条来自网关 NDJSON 通道的业务记录（capture 回放或现场新帧）。 */
  ingest(row, meta = {}) {
    const record = {
      ...row,
      _ingestSeq: this.rows.length + 1,
      _logicalMs: meta.logicalMs ?? null,
      _source: meta.source ?? 'gateway',
    };
    this.rows.push(record);
    const d = row.data ?? {};

    if (row.kind === 'store') this._applyStore(record);
    else if (row.kind === 'sync') {
      if (d.node && Number.isFinite(d.boot)) this.boot.set(d.node, d.boot);
    } else if (row.kind === 'service') {
      if (d.node && Number.isFinite(d.boot)) this.boot.set(d.node, d.boot);
    } else if (row.kind === 'edge') {
      if (d.from && d.to) this.edgeState.set(`${d.from}→${d.to}`, { ...d, seq: row.arrival ?? this.rows.length });
    } else if (row.kind === 'cue') this._applyCue(record);
    else if (row.kind === 'play') {
      this.plays.push(record);
      if (d.node && Number.isFinite(d.boot)) this.boot.set(d.node, d.boot);
    }
    return record;
  }

  _applyStore(record) {
    const d = record.data;
    this.storeReports.push(record);
    if (!d.node || !d.slot || !d.program) return;
    if (Number.isFinite(d.boot)) this.boot.set(d.node, d.boot);
    const nodeSlots = this.slotPrograms.get(d.node) ?? new Map();
    this.slotPrograms.set(d.node, nodeSlots);
    const slotKey = String(d.slot);
    const byProgram = nodeSlots.get(slotKey) ?? new Map();
    nodeSlots.set(slotKey, byProgram);
    const entry = byProgram.get(d.program) ?? {
      node: d.node,
      slot: Number(d.slot),
      program: d.program,
      boot: d.boot ?? null,
      persistent: false,
      storedMs: null,
      sources: [],
      parts: new Map(),
    };
    // 只在同一启动周期内更新存储事实；跨 boot 的 store 仅作为历史证据保留在 rows。
    const sameBoot = entry.boot == null || d.boot == null || entry.boot === d.boot;
    if (sameBoot) {
      entry.boot = d.boot ?? entry.boot;
      entry.persistent = Boolean(d.persistent) || entry.persistent;
      entry.storedMs = d.storedMs ?? entry.storedMs;
    }
    entry.sources.push({ arrival: record.arrival, boot: d.boot, atMs: d.storedMs ?? null });
    for (const partName of d.parts ?? []) {
      const existing = entry.parts.get(partName) ?? { name: partName, state: 'reported', evidence: [] };
      // 协议写回/读回的 verified 证据强于 store 汇总回报，不得被后续上报降级；
      // 跨启动周期的回报只作历史证据（stale-boot），不覆盖当前周期状态。
      if (existing.state !== 'verified') {
        existing.state = sameBoot ? 'reported' : 'stale-boot';
      }
      existing.evidence.push({ kind: 'store-report', arrival: record.arrival, boot: d.boot, persistent: d.persistent });
      if (d.offset !== undefined && existing.state !== 'verified') {
        existing.offsetEndpoint = d.offset;
        existing.state = 'offset-reported';
      }
      if (Array.isArray(d.ranges)) existing.ranges = d.ranges;
      if (d.digest) existing.digest = d.digest;
      entry.parts.set(partName, existing);
    }
    byProgram.set(d.program, entry);
  }

  /** 登记灯端协议的真实写回/读回证据（offset 回复或 range HTTP 响应）。 */
  recordLampEvidence(ev) {
    this.writes.push({ seq: this.writes.length + 1, at: Date.now(), ...ev });
    if (ev.boot !== undefined && ev.node) this.boot.set(ev.node, ev.boot);

    if (!ev.node || !ev.slot || !ev.program) return;
    const nodeSlots = this.slotPrograms.get(ev.node) ?? new Map();
    this.slotPrograms.set(ev.node, nodeSlots);
    const slotKey = String(ev.slot);
    const byProgram = nodeSlots.get(slotKey) ?? new Map();
    nodeSlots.set(slotKey, byProgram);
    const entry = byProgram.get(ev.program) ?? {
      node: ev.node,
      slot: Number(ev.slot),
      program: ev.program,
      boot: ev.boot ?? null,
      persistent: false,
      sources: [],
      parts: new Map(),
    };
    entry.boot = ev.boot ?? entry.boot;
    if (ev.persistent !== undefined) entry.persistent = Boolean(ev.persistent) || entry.persistent;
    const partName = ev.partName ?? ev.part ?? null;
    if (partName) {
      const part = entry.parts.get(partName) ?? { name: partName, evidence: [] };
      if (ev.sha256) part.sha256 = ev.sha256;
      if (ev.size !== undefined) part.size = ev.size;
      if (ev.endpoint !== undefined) part.offsetEndpoint = ev.endpoint;
      if (ev.ranges) part.ranges = ev.ranges;
      if (ev.digest) part.digest = ev.digest;
      part.state = ev.complete ? 'verified' : ev.state ?? 'partial';
      part.evidence.push({ source: ev.source ?? 'lamp-protocol', boot: ev.boot, detail: ev.detail ?? null, atMs: ev.atMs ?? null });
      entry.parts.set(partName, part);
    }
    byProgram.set(ev.program, entry);
  }

  /** 登记中继空口事件（POST 受理或 status 轮询到的 accepted/sent/interrupted）。 */
  recordHopEvent(event) {
    const existing = this.hopEvents.find((e) => e.seq === event.seq && event.seq != null);
    if (existing) return existing;
    const record = { loggedAt: this.hopEvents.length + 1, ...event };
    this.hopEvents.push(record);
    if (event.epoch !== undefined) this.relayEpoch = event.epoch;
    if (event.now !== undefined) this.relayNow = event.now;
    if (Array.isArray(event.disabled)) this.relayDisabled = new Set(event.disabled);
    if (event.seq != null) this.relayCursor = Math.max(this.relayCursor, event.seq);
    return record;
  }

  recordRelayStatus(status) {
    this.relayEpoch = status.epoch ?? this.relayEpoch;
    this.relayNow = status.now ?? this.relayNow;
    if (Array.isArray(status.disabled)) this.relayDisabled = new Set(status.disabled);
    for (const ev of status.events ?? []) this.recordHopEvent(ev);
  }

  cueKey(node, program, boot) {
    return `${node}|${program}#${boot ?? '?'}`;
  }

  _cueBoot(d) {
    return Number.isFinite(d.boot) ? d.boot : (this.boot.get(d.node) ?? null);
  }

  _applyCue(record) {
    const d = record.data;
    const boot = this._cueBoot(d);
    const key = this.cueKey(d.node, d.program, boot);
    const cue = this.cues.get(key) ?? {
      node: d.node,
      program: d.program,
      history: [],
      state: 'unknown',
      boot,
      scheduledMs: d.scheduledMs ?? null,
      latestEndMs: d.latestEndMs ?? null,
      slot: d.slot ?? null,
    };
    cue.history.push({ arrival: record.arrival, ...d });
    if (Number.isFinite(boot)) cue.boot = boot;
    if (d.scheduledMs !== undefined) cue.scheduledMs = d.scheduledMs;
    if (d.latestEndMs !== undefined) cue.latestEndMs = d.latestEndMs;
    if (d.slot !== undefined) cue.slot = d.slot;
    // 状态只在同一启动周期实例内流转：旧周期的 cancelled/ended 不能解锁
    // 新周期已 armed 的命令与存位（README 契约）。
    if (['armed', 'cancelled', 'ended'].includes(d.status)) cue.state = d.status;
    this.cues.set(key, cue);
  }

  recordOutbound(message, meta = {}) {
    const record = { seq: this.outbound.length + 1, sentAt: meta.atMs ?? null, line: message, ...meta };
    this.outbound.push(record);
    // 值班台发出的开播/取消命令也进入 cue 生命周期（等待设备回报确认）。
    const d = message?.data ?? {};
    if (message?.kind === 'cue' && d.node && d.program) {
      const boot = Number.isFinite(d.boot) ? d.boot : (this.boot.get(d.node) ?? null);
      const key = this.cueKey(d.node, d.program, boot);
      const cue = this.cues.get(key) ?? { node: d.node, program: d.program, history: [], state: 'commanded', boot };
      cue.command = { ...d, sentAt: meta.atMs ?? null };
      cue.boot = boot;
      cue.scheduledMs = d.scheduledMs ?? cue.scheduledMs;
      cue.latestEndMs = d.latestEndMs ?? cue.latestEndMs;
      if (d.command === 'cancel') cue.commandState = 'cancel-sent';
      else cue.commandState = 'start-sent';
      this.cues.set(key, cue);
    }
    return record;
  }

  recordDecision(decision) {
    this.decisions.push({ seq: this.decisions.length + 1, atMs: decision.atMs ?? null, ...decision });
  }

  recordFault(fault) {
    this.faults.push({ seq: this.faults.length + 1, atMs: fault.atMs ?? null, ...fault });
  }

  recordConnection(event) {
    this.connectionEvents.push({ seq: this.connectionEvents.length + 1, at: Date.now(), ...event });
  }

  recordClockMark(from, to, reason) {
    this.clockMarks.push({ from, to, reason });
  }

  // ---- 派生视图 -----------------------------------------------------------

  currentBoot(node) {
    return this.boot.get(node) ?? null;
  }

  /** 节点上某节目在当前已知启动周期内的存位条目（可能来自报告或协议证据）。 */
  slotEntry(node, slot, program) {
    return this.slotPrograms.get(node)?.get(String(slot))?.get(program) ?? null;
  }

  /**
   * 汇总某节点某节目各片段的到达状态。
   * 返回每个片段 { name, status, verified, persistent, boot, ranges, endpoint, digest, evidenceCount }。
   */
  programOnNode(node, program, { expectedParts = ['intro', 'path'] } = {}) {
    const nodeSlots = this.slotPrograms.get(node);
    if (!nodeSlots) {
      return { node, program, present: false, parts: expectedParts.map((name) => ({ name, status: 'absent' })), complete: false, verified: false };
    }
    // 一个节目可能出现在多个存位（旧周期/迁移）；优先当前 boot 且证据最新的条目。
    const matches = [];
    for (const [slotKey, byProgram] of nodeSlots) {
      const entry = byProgram.get(program);
      if (entry) matches.push({ slot: Number(slotKey), entry });
    }
    matches.sort((a, b) => (b.entry.boot ?? 0) - (a.entry.boot ?? 0) || a.slot - b.slot);
    const currentBoot = this.boot.get(node);
    const chosen = matches.find((m) => currentBoot == null || m.entry.boot == null || m.entry.boot === currentBoot) ?? matches[0] ?? null;

    const parts = expectedParts.map((name) => {
      const part = chosen?.entry.parts.get(name);
      if (!part) return { name, status: 'absent', slot: chosen?.slot ?? null };
      const complete = this._partComplete(part);
      return {
        name,
        slot: chosen.slot,
        boot: chosen.entry.boot,
        status: part.state ?? (complete ? 'complete' : 'partial'),
        complete,
        verified: part.state === 'verified' || Boolean(part.digest && complete && part.evidence.some((e) => e.source === 'lamp-protocol')),
        persistent: chosen.entry.persistent,
        ranges: part.ranges ?? null,
        endpoint: part.offsetEndpoint ?? null,
        digest: part.digest ?? null,
        sha256: part.sha256 ?? part.digest ?? null,
        size: part.size ?? null,
        evidenceCount: part.evidence.length,
        evidence: part.evidence,
      };
    });
    const complete = parts.every((p) => p.complete);
    const verified = parts.every((p) => p.verified);
    return {
      node,
      program,
      present: matches.length > 0,
      slot: chosen?.slot ?? null,
      boot: chosen?.entry.boot ?? null,
      currentBoot,
      bootMatchesCurrent: chosen ? chosen.entry.boot === currentBoot : null,
      persistent: chosen?.entry.persistent ?? false,
      parts,
      complete,
      verified,
      allMatches: matches.map((m) => ({ slot: m.slot, boot: m.entry.boot, persistent: m.entry.persistent, parts: [...m.entry.parts.keys()] })),
    };
  }

  _partComplete(part) {
    if (part.state === 'verified') return true;
    if (Array.isArray(part.ranges) && part.ranges.length === 1 && part.ranges[0][0] === 0 && part.size && part.ranges[0][1] === part.size) {
      return true;
    }
    if (part.offsetEndpoint !== undefined && part.size !== undefined && part.offsetEndpoint === part.size) return true;
    if (part.state === 'reported' && part.evidence.some((e) => e.kind === 'store-report')) {
      // store 报告只列出片段名；调用方按资料长度与后续协议核验决定是否采信。
      return false;
    }
    return false;
  }

  /** 按片段摘要在某节点上查找已核验证据（节目修订沿用未变片段时用）。 */
  findVerifiedDigest(node, digest, { currentBoot = null } = {}) {
    const nodeSlots = this.slotPrograms.get(node);
    if (!nodeSlots || !digest) return null;
    for (const [slotKey, byProgram] of nodeSlots) {
      for (const [programId, entry] of byProgram) {
        for (const [partName, part] of entry.parts) {
          const matches = (part.sha256 === digest || part.digest === digest);
          if (!matches || part.state !== 'verified') continue;
          if (currentBoot != null && entry.boot != null && entry.boot !== currentBoot) continue;
          return { node, slot: Number(slotKey), program: programId, partName, boot: entry.boot, persistent: entry.persistent };
        }
      }
    }
    return null;
  }

  /** 被未结束 cue 引用而占用、不得重新分配的存位：`${node}:${slot}`。 */
  pinnedSlots({ atMs = null } = {}) {
    const pinned = new Map();
    for (const cue of this.cues.values()) {
      const finished = cue.state === 'ended' || cue.state === 'cancelled';
      if (finished) continue;
      // armed 或已发开播命令但尚无结束回报：持续占用。
      // 即使已过 latestEndMs，没有设备证实结束/取消也不解绑（保守规则）。
      const slot = cue.slot ?? this._inferSlot(cue.node, cue.program);
      if (slot == null) continue;
      const key = `${cue.node}:${slot}`;
      pinned.set(key, { node: cue.node, slot, program: cue.program, state: cue.state, scheduledMs: cue.scheduledMs, latestEndMs: cue.latestEndMs, atMs });
    }
    return pinned;
  }

  _inferSlot(node, program) {
    const nodeSlots = this.slotPrograms.get(node);
    if (!nodeSlots) return null;
    for (const [slotKey, byProgram] of nodeSlots) {
      if (byProgram.has(program)) return Number(slotKey);
    }
    return null;
  }

  /** 节点最新一条 play 回报（可按 boot 过滤）。 */
  latestPlay(node, { boot = null } = {}) {
    for (let i = this.plays.length - 1; i >= 0; i -= 1) {
      const d = this.plays[i].data;
      if (d.node !== node) continue;
      if (boot != null && d.boot !== boot) continue;
      return this.plays[i];
    }
    return null;
  }

  /** 中继事实按突发 id 归组（含受理与所有状态事件）。 */
  hopsByBurst() {
    const map = new Map();
    for (const ev of this.hopEvents) {
      if (!ev.id) continue;
      const list = map.get(ev.id) ?? [];
      list.push(ev);
      map.set(ev.id, list);
    }
    return map;
  }

  /** 可 JSON 序列化的节点-存位-节目-片段树（值班面板/API 用）。 */
  fragmentTree() {
    const tree = {};
    for (const [node, nodeSlots] of this.slotPrograms) {
      tree[node] = {};
      for (const [slot, byProgram] of nodeSlots) {
        tree[node][slot] = {};
        for (const [program, entry] of byProgram) {
          tree[node][slot][program] = {
            boot: entry.boot,
            persistent: entry.persistent,
            storedMs: entry.storedMs ?? null,
            parts: Object.fromEntries([...entry.parts].map(([name, p]) => [name, {
              state: p.state,
              sha256: p.sha256 ?? null,
              size: p.size ?? null,
              ranges: p.ranges ?? null,
              digest: p.digest ?? null,
              endpoint: p.offsetEndpoint ?? null,
              evidence: p.evidence,
            }])),
            sources: entry.sources,
          };
        }
      }
    }
    return tree;
  }

  snapshot() {
    return {
      nowMs: this.nowMs,
      fragmentTree: this.fragmentTree(),
      counts: {
        reports: this.rows.length,
        outbound: this.outbound.length,
        hopEvents: this.hopEvents.length,
        writes: this.writes.length,
        decisions: this.decisions.length,
        faults: this.faults.length,
        requests: this.requests.length,
      },
      boot: Object.fromEntries(this.boot),
      relay: { epoch: this.relayEpoch, now: this.relayNow, disabled: [...this.relayDisabled], cursor: this.relayCursor },
      edgeState: Object.fromEntries(this.edgeState),
      requests: this.requests,
      decisions: this.decisions,
      faults: this.faults,
      cues: [...this.cues.values()].map((c) => ({
        node: c.node,
        program: c.program,
        state: c.state,
        boot: c.boot,
        scheduledMs: c.scheduledMs,
        latestEndMs: c.latestEndMs,
        slot: c.slot,
        commandState: c.commandState ?? null,
        history: c.history,
      })),
      plays: this.plays.map((r) => ({ arrival: r.arrival, ...r.data })),
      hopEvents: this.hopEvents,
      writes: this.writes.map((w) => ({ ...w, bytes: undefined })),
      reports: this.rows.map((r) => ({ arrival: r.arrival, device: r.device, kind: r.kind, data: r.data })),
      connectionEvents: this.connectionEvents,
      clockMarks: this.clockMarks,
    };
  }
}
