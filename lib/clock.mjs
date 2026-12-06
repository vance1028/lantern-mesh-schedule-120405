// 现场时基与各灯本地时钟的换算。
//
// 资料中的所有时段都以现场时基（site ms）表示，前闭后开。每盏灯在每个启动周期
// （boot）内有自己的本地毫秒时钟；`sync` 观测点给出一个锚点
//   (localMs=L0, siteMs=S0, toleranceMs=T)
// 合同里的 clockDriftPpm 给出该节点时钟相对现场时基的最大频偏（百万分比）。
// service 回报里的 syncErrorMs 与 sync 锚点误差描述同一时钟的不确定性，
// 换算时取适用观测中能保证覆盖的边界（较大的误差界），再叠加随观测距离
// 增长的漂移上界。所有区间都向保守方向取整，保证调度/核验不会漏掉边界。

const PPM = 1_000_000;

export class LogicalClock {
  constructor(nowMs = 0) {
    this.nowMs = nowMs;
    this.history = [];
  }

  set(ms, { reason = '' } = {}) {
    const value = Math.floor(ms);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`现场时钟只能前进到非负整数毫秒，收到 ${ms}`);
    }
    if (value < this.nowMs) {
      throw new RangeError(`现场时钟不能回拨：${this.nowMs} -> ${value}`);
    }
    if (value !== this.nowMs) this.history.push({ from: this.nowMs, to: value, reason });
    this.nowMs = value;
    return value;
  }

  advance(deltaMs, opts) {
    return this.set(this.nowMs + Math.max(0, Math.floor(deltaMs)), opts);
  }
}

const bootKey = (node, boot) => `${node}#${boot ?? '?'}`;

export class ClockModel {
  constructor({ driftPpm = {} } = {}) {
    this.driftPpm = driftPpm;
    /** @type {Map<string, Array<{localMs:number,siteMs:number,toleranceMs:number,seq:number}>>} */
    this.anchors = new Map();
    /** node -> 最新一次 service.syncErrorMs */
    this.serviceError = new Map();
    /** node -> 最新 service 观测（含电池/可联系时段） */
    this.service = new Map();
  }

  /** 吸收一条 NDJSON 业务回报中的时钟相关字段。 */
  absorb(row) {
    const d = row?.data ?? {};
    if (row.kind === 'sync' && d.node && Number.isFinite(d.localMs) && Number.isFinite(d.siteMs)) {
      this.addAnchor({
        node: d.node,
        boot: d.boot,
        localMs: d.localMs,
        siteMs: d.siteMs,
        toleranceMs: d.toleranceMs ?? 0,
        seq: row.arrival ?? row.seq ?? 0,
      });
    }
    if (row.kind === 'service' && d.node) {
      this.service.set(d.node, { ...d, seq: row.arrival ?? row.seq ?? 0 });
      if (Number.isFinite(d.syncErrorMs)) this.serviceError.set(d.node, d.syncErrorMs);
    }
  }

  addAnchor({ node, boot, localMs, siteMs, toleranceMs = 0, seq = 0 }) {
    const key = bootKey(node, boot);
    const list = this.anchors.get(key) ?? [];
    list.push({ localMs: Number(localMs), siteMs: Number(siteMs), toleranceMs: Number(toleranceMs) || 0, seq });
    list.sort((a, b) => a.seq - b.seq);
    this.anchors.set(key, list);
    return key;
  }

  setServiceError(node, syncErrorMs) {
    this.serviceError.set(node, Number(syncErrorMs) || 0);
  }

  driftOf(node) {
    return Number(this.driftPpm[node] ?? 0) || 0;
  }

  /** 该节点当前适用的时钟误差界（锚点容差与 service 同步误差取覆盖性较大者）。 */
  errorBound(node, anchor) {
    const serviceErr = this.serviceError.get(node) ?? 0;
    return Math.max(anchor?.toleranceMs ?? 0, serviceErr);
  }

  /**
   * 把某启动周期内的灯端本地时间戳换算为现场时间区间。
   * 返回 { available, center, low, high, anchors:[...] }；无锚点时 available=false。
   */
  localToSite(node, boot, localMs) {
    const list = this.anchors.get(bootKey(node, boot));
    if (!list || list.length === 0) return { available: false, node, boot, localMs };
    const x = Number(localMs);
    let low = Infinity;
    let high = -Infinity;
    let centerSum = 0;
    const used = [];
    for (const a of list) {
      const center = a.siteMs + (x - a.localMs);
      const driftTerm = (this.driftOf(node) * Math.abs(x - a.localMs)) / PPM;
      const radius = this.errorBound(node, a) + driftTerm;
      low = Math.min(low, center - radius);
      high = Math.max(high, center + radius);
      centerSum += center;
      used.push({ ...a, center, radius });
    }
    return {
      available: true,
      node,
      boot,
      localMs: x,
      center: centerSum / list.length,
      low: Math.floor(low),
      high: Math.ceil(high),
      anchors: used,
    };
  }

  /** 把现场时刻换算为某启动周期灯端本地时间区间（用于判断灯应在其本地时钟何时动作）。 */
  siteToLocal(node, boot, siteMs) {
    const list = this.anchors.get(bootKey(node, boot));
    if (!list || list.length === 0) return { available: false, node, boot, siteMs };
    const s = Number(siteMs);
    let low = Infinity;
    let high = -Infinity;
    let centerSum = 0;
    const used = [];
    for (const a of list) {
      const center = a.localMs + (s - a.siteMs);
      const driftTerm = (this.driftOf(node) * Math.abs(s - a.siteMs)) / PPM;
      const radius = this.errorBound(node, a) + driftTerm;
      low = Math.min(low, center - radius);
      high = Math.max(high, center + radius);
      centerSum += center;
      used.push({ ...a, center, radius });
    }
    return {
      available: true,
      node,
      boot,
      siteMs: s,
      center: Math.round(centerSum / list.length),
      low: Math.floor(low),
      high: Math.ceil(high),
      anchors: used,
    };
  }

  /**
   * 判断一条 play/sinceMs 时间戳使用的时基。
   * 新灯可能直接报告现场/轮次时基，旧灯报告本地时钟；数值与锚点两轴都比较，
   * 不能确定时返回 ambiguous，由值班台展示两种换算，绝不静默把旧周期当成新一轮。
   */
  classifyTimestamp(node, boot, value) {
    const t = Number(value);
    const asLocal = this.localToSite(node, boot, t);
    const list = this.anchors.get(bootKey(node, boot));
    if (!asLocal.available || !list) {
      return { basis: 'unknown', value: t, asLocal: null, asSite: { center: t } };
    }
    const a = list[list.length - 1];
    const err = this.errorBound(node, a);
    // 与锚点现场轴上的观测时刻比较：若 t 落在 siteMs 附近（含误差/漂移），
    // 说明该时间戳本身就是现场时基读数。
    const siteAxisDistance = Math.abs(t - a.siteMs);
    const localAxisDistance = Math.abs(t - a.localMs);
    const siteLike = siteAxisDistance <= err + (this.driftOf(node) * Math.abs(t - a.siteMs)) / PPM + 1;
    const localLike = localAxisDistance <= err + (this.driftOf(node) * Math.abs(t - a.localMs)) / PPM + 1;
    let basis = 'local';
    if (siteLike && !localLike) basis = 'site';
    else if (siteLike && localLike) basis = 'ambiguous';
    return {
      basis,
      value: t,
      asLocal,
      asSite: { center: t, low: Math.floor(t - err), high: Math.ceil(t + err) },
      anchor: { localMs: a.localMs, siteMs: a.siteMs, toleranceMs: a.toleranceMs },
    };
  }

  /**
   * 校验同一连续指示组内各灯在同一次发布中的实际开播偏差。
   * reports: [{node, boot, sinceMs}]（play 回报）。
   * 返回名义最大偏差与按不确定区间保证覆盖的最大可能偏差。
   */
  checkGroup(reports, { toleranceMs = 140 } = {}) {
    const converted = reports.map((r) => {
      const cls = this.classifyTimestamp(r.node, r.boot, r.sinceMs);
      // site 时基的回报直接使用；local/ambiguous 采用保守区间（ambiguous 取两解释的外包）。
      let interval;
      if (cls.basis === 'site') {
        interval = cls.asSite;
      } else if (cls.asLocal.available) {
        interval = cls.asLocal;
        if (cls.basis === 'ambiguous') {
          interval = {
            center: cls.asLocal.center,
            low: Math.min(cls.asLocal.low, cls.asSite.low),
            high: Math.max(cls.asLocal.high, cls.asSite.high),
          };
        }
      } else {
        interval = { center: r.sinceMs, low: r.sinceMs, high: r.sinceMs };
      }
      return { ...r, basis: cls.basis, site: interval };
    });
    let nominalGap = 0;
    let worstGap = 0;
    for (let i = 0; i < converted.length; i += 1) {
      for (let j = i + 1; j < converted.length; j += 1) {
        const a = converted[i].site;
        const b = converted[j].site;
        nominalGap = Math.max(nominalGap, Math.abs(a.center - b.center));
        // 两个真实时刻分别落在 [low,high] 内，其差的最大可能绝对值：
        worstGap = Math.max(worstGap, Math.max(Math.abs(a.low - b.high), Math.abs(a.high - b.low)));
      }
    }
    return {
      toleranceMs,
      nominalGapMs: nominalGap,
      worstCaseGapMs: worstGap,
      nominalWithin: nominalGap <= toleranceMs,
      guaranteedWithin: worstGap <= toleranceMs,
      converted,
    };
  }
}
