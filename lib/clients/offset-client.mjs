// 旧灯（a1，offset 格式）二进制协议客户端。
// 帧：2 字节大端帧体长度（=8+数据长度），帧体 = 操作码1 + 存位1 + 请求编号2
//     + 写入起点4 + 数据；回复帧体 13 字节：结果1 + 请求编号2 + 启动周期2
//     + 字节端点4 + 本地毫秒4。只能从当前字节端点连续追加，存位上限 8192。

import { createConnection } from 'node:net';

export const OFFSET_RESULT = {
  OK: 0x80,
  BAD_OFFSET: 0x81,
  BAD_REQUEST: 0x82,
  NO_SLOT: 0x83,
};
export const OFFSET_MAX_DATA = 504; // 帧体最长 512 - 8 字节帧头
export const OFFSET_MAX_SLOT = 8192;

export class OffsetProtocolError extends Error {
  constructor(message, reply) {
    super(message);
    this.name = 'OffsetProtocolError';
    this.reply = reply;
  }
}

export class OffsetLampClient {
  constructor({ host = '127.0.0.1', port, timeoutMs = 4000 } = {}) {
    if (!Number.isInteger(port)) throw new RangeError('offset 灯端口无效');
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.requestCounter = (Math.floor(Math.random() * 60000) + 1) & 0xffff;
  }

  _nextRequestId() {
    this.requestCounter = (this.requestCounter + 1) & 0xffff;
    return this.requestCounter;
  }

  /** 发送一帧并等待对应请求编号的回复（TCP 上可能半包/粘包，按长度切帧）。 */
  exchange(body) {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      let buffered = Buffer.alloc(0);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new OffsetProtocolError('旧灯应答超时'));
      }, this.timeoutMs);
      timer.unref?.();

      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };

      socket.on('connect', () => {
        const frame = Buffer.alloc(2 + body.length);
        frame.writeUInt16BE(body.length, 0);
        body.copy(frame, 2);
        socket.write(frame);
      });
      socket.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        while (buffered.length >= 2) {
          const size = buffered.readUInt16BE(0);
          if (size < 13 || size > 512) return fail(new OffsetProtocolError(`回复帧长度异常：${size}`));
          if (buffered.length < size + 2) return;
          const replyBody = buffered.subarray(2, size + 2);
          buffered = buffered.subarray(size + 2);
          if (replyBody.length < 13) continue;
          const reply = {
            resultCode: replyBody.readUInt8(0),
            result: replyBody.readUInt8(0) & 0x0f,
            request: replyBody.readUInt16BE(1),
            boot: replyBody.readUInt16BE(3),
            endpoint: replyBody.readUInt32BE(5),
            localMs: replyBody.readUInt32BE(9),
            raw: Buffer.from(replyBody),
          };
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.end();
          resolve(reply);
        }
      });
      socket.on('error', (error) => fail(error));
      socket.on('close', () => {
        if (!settled) fail(new OffsetProtocolError('旧灯连接在收到完整回复前关闭'));
      });
    });
  }

  _buildBody(operation, slot, requestId, offset, data = Buffer.alloc(0)) {
    const body = Buffer.alloc(8 + data.length);
    body.writeUInt8(operation, 0);
    body.writeUInt8(slot, 1);
    body.writeUInt16BE(requestId, 2);
    body.writeUInt32BE(offset >>> 0, 4);
    data.copy(body, 8);
    return body;
  }

  /** 操作码 1：读存位进度（从起点连续写入的字节端点 + 本地时钟 + 启动周期）。 */
  async readProgress(slot) {
    const reply = await this.exchange(this._buildBody(1, slot, this._nextRequestId(), 0));
    if (reply.resultCode !== OFFSET_RESULT.OK) {
      throw new OffsetProtocolError(`读进度失败 slot=${slot} code=0x${reply.resultCode.toString(16)}`, reply);
    }
    return reply;
  }

  /** 操作码 2：在指定起点追加一段非空数据；成功回复携带物理存位端点。 */
  async writeAt(slot, offset, data, { requestId } = {}) {
    if (!data.length) throw new RangeError('写请求数据不能为空');
    if (data.length > OFFSET_MAX_DATA) throw new RangeError(`单帧数据最多 ${OFFSET_MAX_DATA} 字节`);
    const id = requestId ?? this._nextRequestId();
    const reply = await this.exchange(this._buildBody(2, slot, id, offset, data));
    return reply;
  }

  /** 操作码 3：清空存位。 */
  async clearSlot(slot) {
    const reply = await this.exchange(this._buildBody(3, slot, this._nextRequestId(), 0));
    if (reply.resultCode !== OFFSET_RESULT.OK) {
      throw new OffsetProtocolError(`清空存位失败 slot=${slot} code=0x${reply.resultCode.toString(16)}`, reply);
    }
    return reply;
  }

  /**
   * 把整段字节按协议分帧顺序追加到存位。先读物理端点以支持断点续发：
   * 若设备端点与预期不一致（例如重启丢了存位 3、或上次写入后端点回包丢失），
   * 以设备回报的连续端点为准继续——旧灯只能追加，而我们的写入始终是
   * 同一字节流的严格前缀，因此从端点续传即可恢复。
   * 返回 { boot, endpoint, frames:[...] }。
   */
  async writeStream(slot, bytes, { chunkSize = OFFSET_MAX_DATA, onFrame } = {}) {
    if (bytes.length > OFFSET_MAX_SLOT) throw new RangeError(`存位最多 ${OFFSET_MAX_SLOT} 字节`);
    const progress = await this.readProgress(slot);
    let endpoint = progress.endpoint;
    const frames = [];
    if (endpoint > bytes.length) {
      throw new OffsetProtocolError(
        `存位 ${slot} 已有 ${endpoint} 字节，超过待写内容 ${bytes.length}，不能安全追加`,
        progress,
      );
    }
    while (endpoint < bytes.length) {
      const chunk = bytes.subarray(endpoint, Math.min(bytes.length, endpoint + chunkSize));
      const reply = await this.writeAt(slot, endpoint, chunk);
      frames.push({ request: reply.request, code: reply.resultCode, boot: reply.boot, endpoint: reply.endpoint });
      onFrame?.(frames[frames.length - 1]);
      if (reply.resultCode === OFFSET_RESULT.BAD_OFFSET) {
        // 起点不合：以物理端点为准续传（可能是并发/重启导致的端点变化）。
        endpoint = reply.endpoint;
        if (endpoint > bytes.length) throw new OffsetProtocolError('设备端点超出待写内容', reply);
        continue;
      }
      if (reply.resultCode !== OFFSET_RESULT.OK) {
        throw new OffsetProtocolError(`追加失败 slot=${slot} code=0x${reply.resultCode.toString(16)} endpoint=${reply.endpoint}`, reply);
      }
      endpoint = reply.endpoint;
    }
    return { boot: progress.boot, endpoint, frames, localMs: progress.localMs };
  }
}
