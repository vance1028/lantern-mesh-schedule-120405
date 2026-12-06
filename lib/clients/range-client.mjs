// 新灯（a2/b1，ranges 格式）HTTP 客户端。
// PUT /slots/<slot>/<sha256> 以 Content-Range: bytes 起-终/总长 写入稀疏范围；
// 服务端返回不含终点的 ranges 与完整片段 digest；X-Flush: yes 在片段完整时
// 请求掉电保留。GET 读回当前片段与启动周期，DELETE 清除片段。

export class RangeLampClient {
  constructor({ baseUrl, timeoutMs = 5000 } = {}) {
    if (!baseUrl) throw new RangeError('range 灯需要 baseUrl');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.timeoutMs = timeoutMs;
  }

  _url(slot, digest) {
    return `${this.baseUrl}/slots/${slot}/${digest}`;
  }

  async _request(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      const text = await response.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = { raw: text };
      }
      return { status: response.status, body, headers: response.headers };
    } finally {
      clearTimeout(timer);
    }
  }

  async getFragment(slot, digest) {
    const { status, body } = await this._request(this._url(slot, digest));
    if (status !== 200) throw new Error(`读回 range 灯失败 slot=${slot} digest=${digest.slice(0, 8)} status=${status} ${JSON.stringify(body)}`);
    return body;
  }

  async deleteFragment(slot, digest) {
    const { status, body } = await this._request(this._url(slot, digest), { method: 'DELETE' });
    if (status !== 200) throw new Error(`删除 range 片段失败 status=${status}`);
    return body;
  }

  /**
   * 写入一个字节范围 [start,end)（end 不含）。
   * Content-Range 头按台架要求携带含终点的 end-1。
   */
  async putRange(slot, digest, totalSize, bytes, start, endExclusive, { flush = false } = {}) {
    if (endExclusive <= start || endExclusive > totalSize) throw new RangeError('范围越界');
    const slice = Buffer.isBuffer(bytes) ? bytes.subarray(start, endExclusive) : Buffer.from(bytes.slice(start, endExclusive));
    const { status, body } = await this._request(this._url(slot, digest), {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        'content-range': `bytes ${start}-${endExclusive - 1}/${totalSize}`,
        ...(flush ? { 'x-flush': 'yes' } : {}),
      },
      body: slice,
    });
    return { status, body };
  }

  /**
   * 把一个完整片段切成若干范围写入；默认按顺序分块并在最后一块带 flush，
   * 也可传入 shuffle=true 先写尾部以产生稀疏接收范围（台架允许乱序/重复）。
   * 每块写后可选读回；最终 GET 校验 ranges 覆盖 [0,size) 且 digest 一致。
   */
  async putFragment(slot, part, { chunkSize = 1024, flush = true, shuffle = false, verify = true } = {}) {
    const { sha256: digest, size, bytes } = part;
    const ranges = [];
    for (let start = 0; start < size; start += chunkSize) {
      ranges.push([start, Math.min(size, start + chunkSize)]);
    }
    const order = shuffle ? [...ranges].reverse() : ranges;
    const writes = [];
    for (let i = 0; i < order.length; i += 1) {
      const [start, end] = order[i];
      const isLast = i === order.length - 1;
      const result = await this.putRange(slot, digest, size, bytes, start, end, { flush: flush && isLast });
      writes.push({ start, end, status: result.status, response: result.body });
      if (result.status !== 200) {
        throw new Error(`range 写入被拒 [${start},${end}) status=${result.status} ${JSON.stringify(result.body)}`);
      }
    }
    let readback = null;
    if (verify) readback = await this.getFragment(slot, digest);
    return { writes, readback, digest, size };
  }

  /** 探测灯是否在线（GET 一个不存在的摘要也会返回 404 JSON；离线返回 503）。 */
  async ping() {
    try {
      const { status, body } = await this._request(`${this.baseUrl}/slots/1/${'0'.repeat(64)}`);
      return { online: status !== 503, status, boot: body?.boot ?? null };
    } catch (error) {
      return { online: false, error: error.message };
    }
  }
}
