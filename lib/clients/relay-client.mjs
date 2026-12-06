// 独立中继空口客户端：POST /relay/burst 登记突发，GET /relay/status 拉取
// accepted/sent/interrupted 发送事实。时钟推进、drop/restore/restart 是台架
// 标准输入控制（独立进程由值班员操作；进程内模拟直接调用台架工厂的 control）。

export class RelayClient {
  constructor({ baseUrl, timeoutMs = 5000 } = {}) {
    if (!baseUrl) throw new RangeError('relay 需要 baseUrl');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.timeoutMs = timeoutMs;
  }

  async postBurst({ id, from, to, offset = 0, startMs, epoch, bytes, digest }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await fetch(`${this.baseUrl}/relay/burst`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-burst-id': id,
          'x-from': from,
          'x-to': to,
          'x-offset': String(offset),
          'x-start-ms': String(startMs),
          'x-epoch': String(epoch),
          ...(digest ? { 'x-digest': digest } : {}),
        },
        body: bytes,
        signal: controller.signal,
      });
      const body = await response.json().catch(() => null);
      return { status: response.status, body };
    } finally {
      clearTimeout(timer);
    }
  }

  async status(after = 0) {
    const response = await fetch(`${this.baseUrl}/relay/status?after=${Number(after) || 0}`);
    if (!response.ok) throw new Error(`中继状态查询失败 status=${response.status}`);
    return response.json();
  }

  /** 拉取游标之后的全部事件并推进本地游标；返回 { status, events }。 */
  async pollAfter(cursor) {
    const status = await this.status(cursor);
    return { status, events: status.events ?? [], cursor: status.events?.reduce((m, e) => Math.max(m, e.seq ?? 0), cursor) ?? cursor };
  }
}
