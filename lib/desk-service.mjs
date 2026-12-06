// 值班节目台服务门面：组合证据台账、时钟模型、资料目录、网关通道与三类台架客户端，
// 对外提供摄入来件、评估台架、规划、下发、开播/取消、组同步核验与快照查询。
// HTTP 服务（lib/http-server.mjs）与 CLI（tools/desk.mjs、tools/night-sim.mjs）
// 都只使用这一层，保证人工入口与自动化模拟走同一套业务规则。

import { ClockModel, LogicalClock } from './clock.mjs';
import { loadSite } from './catalog.mjs';
import { Ledger } from './ledger.mjs';
import { buildPlan, evaluateRouteRequest, nodeProgramReadiness } from './planner.mjs';
import { pollRelay } from './dispatcher.mjs';

export class DeskService {
  /**
   * @param {object} opts
   * @param {object} opts.contract
   * @param {object} opts.catalog loadSite() 结果
   * @param {Ledger} [opts.ledger]
   * @param {ClockModel} [opts.clockModel]
   * @param {LogicalClock} [opts.logicalClock]
   * @param {import('./clients/feed-client.mjs').FeedClient} [opts.feed]
   * @param {import('./clients/relay-client.mjs').RelayClient} [opts.relay]
   * @param {Function} [opts.relayControl] 进程内中继台架 control（模拟时钟/故障）
   * @param {Map<string, import('./clients/offset-client.mjs').OffsetLampClient>} [opts.offsetClients]
   * @param {Map<string, import('./clients/range-client.mjs').RangeLampClient>} [opts.rangeClients]
   */
  constructor(opts) {
    this.contract = opts.contract;
    this.catalog = opts.catalog;
    this.ledger = opts.ledger ?? new Ledger();
    this.clockModel = opts.clockModel ?? new ClockModel({ driftPpm: opts.contract.clockDriftPpm ?? {} });
    this.clock = opts.logicalClock ?? new LogicalClock(0);
    this.ledger.setNow(this.clock.nowMs);
    this.feed = opts.feed ?? null;
    this.relay = opts.relay ?? null;
    this.relayControl = opts.relayControl ?? null;
    this.offsetClients = opts.offsetClients ?? new Map();
    this.rangeClients = opts.rangeClients ?? new Map();
    this._planCache = null;
    if (this.feed) this.attachFeed(this.feed);
  }

  attachFeed(client) {
    client.on('row', (row) => this.ingestRow(row));
    client.on('connect', () => this.ledger.recordConnection({ phase: 'connect', port: client.port }));
    client.on('disconnect', () => this.ledger.recordConnection({ phase: 'disconnect', port: client.port }));
    client.on('error', (error) => this.ledger.recordConnection({ phase: 'error', error: String(error?.message ?? error) }));
    return client;
  }

  /** 摄入一条网关业务记录：入台账 + 吸收时钟锚点。 */
  ingestRow(row) {
    const record = this.ledger.ingest(row, { logicalMs: this.clock.nowMs });
    this.clockModel.absorb(row);
    this._planCache = null;
    return record;
  }

  /** 推进现场逻辑时钟；若持有进程内中继台架句柄则同步其中继时钟（单调）。 */
  setClock(ms, { syncRelay = true, reason = 'operator' } = {}) {
    const previous = this.clock.nowMs;
    this.clock.set(ms, { reason });
    this.ledger.setNow(this.clock.nowMs);
    this.ledger.recordClockMark(previous, this.clock.nowMs, reason);
    if (syncRelay && this.relayControl) {
      try {
        this.relayControl(`clock ${this.clock.nowMs}`);
      } catch (error) {
        this.ledger.recordFault({ atMs: this.clock.nowMs, kind: 'relay-clock', error: error.message });
      }
    }
    this._planCache = null;
    return this.clock.nowMs;
  }

  /** 载入 desk-requests 来件（承诺类与换路类）。 */
  loadRequests(rows) {
    for (const row of rows) this.ingestRequest(row);
    return this.ledger.requests;
  }

  ingestRequest(row) {
    const exists = this.ledger.requests.some((r) => r.atMs === row.atMs && r.program === row.program && JSON.stringify(r.proposedRoute ?? null) === JSON.stringify(row.proposedRoute ?? null));
    if (!exists) this.ledger.requests.push(row);
    let decision = null;
    if (row.proposedRoute && row.earliestMs == null) {
      decision = evaluateRouteRequest({
        contract: this.contract,
        catalog: this.catalog,
        ledger: this.ledger,
        clockModel: this.clockModel,
        nowMs: this.clock.nowMs,
        req: row,
      });
      this.ledger.recordDecision({ kind: 'route-request', atMs: row.atMs ?? this.clock.nowMs, request: row, decision });
    } else {
      this.ledger.recordDecision({ kind: 'commitment-intake', atMs: row.atMs ?? this.clock.nowMs, request: row, status: 'recorded' });
    }
    this._planCache = null;
    return { stored: !exists, decision };
  }

  /** 轮询中继并对所有已登记灯节点做一次真实读回核验。 */
  async assess({ pollRelayFirst = true } = {}) {
    const result = { atMs: this.clock.nowMs, relay: null, lamps: {}, errors: [] };
    if (pollRelayFirst && this.relay) {
      try {
        const polled = await pollRelay(this.relay, this.ledger);
        result.relay = { epoch: polled.status.epoch, now: polled.status.now, newEvents: polled.events.length, cursor: polled.cursor };
      } catch (error) {
        result.errors.push({ stage: 'relay', error: error.message });
      }
    }

    for (const [node, client] of this.offsetClients) {
      const nodeResult = { kind: 'offset', slots: [] };
      const slotCount = this.contract.nodes[node]?.slots ?? 3;
      for (let slot = 1; slot <= slotCount; slot += 1) {
        try {
          const progress = await client.readProgress(slot);
          const programId = this._programForOffsetSlot(node, slot);
          this.ledger.recordLampEvidence({
            node, slot, program: programId ?? '_progress',
            boot: progress.boot, endpoint: progress.endpoint, size: null,
            complete: false, state: 'progress-read', source: 'offset-read-progress', atMs: this.clock.nowMs,
            detail: { localMs: progress.localMs, resultCode: `0x${progress.resultCode.toString(16)}` },
          });
          // 旧灯只回连续端点；若该存位对应资料节目，按片段拼接边界逐段核验。
          const program = this.catalog.programs.get(programId) ?? this.catalog.extraPrograms?.get(programId);
          if (program) {
            let boundary = 0;
            for (const part of program.parts.values()) {
              boundary += part.size;
              const complete = progress.endpoint >= boundary;
              this.ledger.recordLampEvidence({
                node, slot, program: program.id, partName: part.name,
                sha256: part.sha256, size: part.size, endpoint: boundary,
                complete, state: complete ? 'verified' : 'partial', boot: progress.boot,
                source: 'offset-read-progress-verify', atMs: this.clock.nowMs,
                detail: { streamEndpoint: progress.endpoint, localMs: progress.localMs },
              });
            }
          }
          nodeResult.slots.push({ slot, boot: progress.boot, endpoint: progress.endpoint, localMs: progress.localMs, program: programId });
        } catch (error) {
          nodeResult.slots.push({ slot, error: error.message });
          result.errors.push({ stage: 'offset-assess', node, slot, error: error.message });
        }
      }
      result.lamps[node] = nodeResult;
    }

    for (const [node, client] of this.rangeClients) {
      const nodeResult = { kind: 'ranges', fragments: [] };
      const nodeSlots = this.ledger.slotPrograms.get(node);
      const seen = new Set();
      if (nodeSlots) {
        for (const [slotKey, byProgram] of nodeSlots) {
          for (const [programId, entry] of byProgram) {
            const program = this.catalog.programs.get(programId) ?? this.catalog.extraPrograms?.get(programId);
            for (const partName of program ? program.parts.keys() : entry.parts.keys()) {
              const part = program?.parts.get(partName);
              const digest = part?.sha256 ?? entry.parts.get(partName)?.digest;
              if (!digest) continue;
              const dedupeKey = `${slotKey}/${digest}`;
              if (seen.has(dedupeKey)) continue;
              seen.add(dedupeKey);
              try {
                const rb = await client.getFragment(Number(slotKey), digest);
                const complete = rb.digest === digest && Array.isArray(rb.ranges) && rb.ranges.length === 1 && rb.ranges[0][0] === 0;
                this.ledger.recordLampEvidence({
                  node, slot: Number(slotKey), program: programId, partName, part: partName,
                  sha256: digest, size: part?.size ?? null, ranges: rb.ranges ?? [], digest: rb.digest ?? null,
                  persistent: rb.persistent ?? false, complete,
                  state: complete ? 'verified' : (rb.ranges?.length ? 'partial' : 'absent'),
                  boot: rb.boot, source: 'range-get-readback', atMs: this.clock.nowMs,
                });
                nodeResult.fragments.push({ slot: Number(slotKey), part: partName, boot: rb.boot, ranges: rb.ranges, digest: rb.digest, persistent: rb.persistent, complete });
              } catch (error) {
                nodeResult.fragments.push({ slot: Number(slotKey), part: partName, error: error.message });
                result.errors.push({ stage: 'range-assess', node, slot: Number(slotKey), part: partName, error: error.message });
              }
            }
          }
        }
      }
      result.lamps[node] = nodeResult;
    }
    this._planCache = null;
    return result;
  }

  _programForOffsetSlot(node, slot) {
    const byProgram = this.ledger.slotPrograms.get(node)?.get(String(slot));
    if (!byProgram) return null;
    // 优先当前 boot 条目。
    const currentBoot = this.ledger.currentBoot(node);
    for (const [program, entry] of byProgram) {
      if (currentBoot == null || entry.boot === currentBoot) return program;
    }
    return byProgram.keys().next().value ?? null;
  }

  /** 生成计划；decisions 为值班员已确认的范围/开始时间选择。 */
  plan(decisions = {}) {
    const plan = buildPlan({
      contract: this.contract,
      catalog: this.catalog,
      ledger: this.ledger,
      clockModel: this.clockModel,
      nowMs: this.clock.nowMs,
      requests: this.ledger.requests,
      decisions,
    });
    this._planCache = plan;
    return plan;
  }

  /** 发送开播 cue（经网关 NDJSON 通道）。收齐核验是前置条件，除非 force。 */
  sendCue({ node, program, scheduledMs, latestEndMs = null, boot = null, force = false, command = 'start' }) {
    const readiness = nodeProgramReadiness(this.ledger, this.catalog, node, program);
    if (command === 'start' && !readiness.ready && !force) {
      throw new Error(`拒绝开播：${node} 当前周期 ${program} 未收齐并核验全部片段（缺 ${readiness.missingParts.join(',') || '证据不足'}）`);
    }
    const targetBoot = boot ?? this.ledger.currentBoot(node);
    const message = {
      device: 'desk',
      kind: 'cue',
      data: {
        node,
        boot: targetBoot,
        program,
        scheduledMs: Math.floor(scheduledMs),
        ...(latestEndMs != null ? { latestEndMs: Math.floor(latestEndMs) } : {}),
        command,
        sentAtMs: this.clock.nowMs,
      },
    };
    const delivered = this.feed ? this.feed.send(message) : false;
    this.ledger.recordOutbound(message, { atMs: this.clock.nowMs, delivered });
    if (!delivered) {
      this.ledger.recordFault({ atMs: this.clock.nowMs, kind: 'feed-unavailable', detail: '网关通道未连接，指令仅登记未发出' });
    }
    return { message, delivered, readiness };
  }

  sendCancel({ node, program, reason = 'operator-cancel' }) {
    return this.sendCue({ node, program, scheduledMs: this.clock.nowMs, command: 'cancel', force: true, ...(reason ? { latestEndMs: null } : {}) });
  }

  /** 核验某连续指示组在同一次发布中的实际开播偏差（基于最新 play 回报）。 */
  checkSectionSync(sectionName, { scheduledMs = null, useLatestPlay = true } = {}) {
    const nodes = this.contract.sections[sectionName] ?? [];
    const reports = [];
    for (const node of nodes) {
      if (useLatestPlay) {
        const play = this.ledger.latestPlay(node);
        if (play) reports.push({ node, boot: play.data.boot, sinceMs: play.data.sinceMs, program: play.data.program });
      }
    }
    const check = this.clockModel.checkGroup(reports, { toleranceMs: this.contract.syncToleranceMs ?? 140 });
    return { section: sectionName, scheduledMs, ...check };
  }

  snapshot() {
    return {
      nowMs: this.clock.nowMs,
      contract: this.contract,
      catalog: {
        programs: [...this.catalog.programs.values()].map((p) => ({
          id: p.id,
          basedOn: p.basedOn ?? null,
          revision: Boolean(p.revision),
          changed: p.changed ?? [],
          parts: [...p.parts.values()].map((part) => ({ name: part.name, size: part.size, sha256: part.sha256 })),
        })),
      },
      clockAnchors: Object.fromEntries(this.clockModel.anchors),
      ledger: this.ledger.snapshot(),
    };
  }
}

/** 从 desk.config.json 构造带真实客户端的服务（CLI serve / HTTP）。 */
export async function createConfiguredService(config, { siteDir } = {}) {
  const site = await loadSite(siteDir ?? config.siteDir);
  const { FeedClient } = await import('./clients/feed-client.mjs');
  const { OffsetLampClient } = await import('./clients/offset-client.mjs');
  const { RangeLampClient } = await import('./clients/range-client.mjs');
  const { RelayClient } = await import('./clients/relay-client.mjs');

  const feed = config.feed?.port ? new FeedClient({ host: config.feed.host ?? '127.0.0.1', port: config.feed.port }) : null;
  const relay = config.relay?.port ? new RelayClient({ baseUrl: `http://${config.relay.host ?? '127.0.0.1'}:${config.relay.port}` }) : null;
  const offsetClients = new Map();
  const rangeClients = new Map();
  for (const [node, endpoint] of Object.entries(config.lamps ?? {})) {
    if (endpoint.kind === 'offset') offsetClients.set(node, new OffsetLampClient({ host: endpoint.host ?? '127.0.0.1', port: endpoint.port }));
    if (endpoint.kind === 'ranges') rangeClients.set(node, new RangeLampClient({ baseUrl: `http://${endpoint.host ?? '127.0.0.1'}:${endpoint.port}` }));
  }
  const service = new DeskService({
    contract: site.contract,
    catalog: site,
    feed,
    relay,
    offsetClients,
    rangeClients,
  });
  if (feed) feed.start();
  // 配置中可预置现场来件。
  if (config.loadRequests !== false) service.loadRequests(site.requests);
  return { service, site, clients: { feed, relay, offsetClients, rangeClients } };
}
