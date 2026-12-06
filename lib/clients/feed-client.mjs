// 网关 NDJSON 通道客户端：以 TCP 长连接接入 tools/device-feed.mjs 接线台。
// 接线台是服务端，值班台（本服务）是连接方；接线台重放的现场记录与
// 台架人工注入的 frame 都会以 NDJSON 行到达；本服务发出的开播/取消指令
// 也以 NDJSON 行写回，接线台只记录、不裁定（回包由现场操作人员按契约录入）。

import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

export class FeedClient extends EventEmitter {
  constructor({ host = '127.0.0.1', port, reconnectMs = 250, name = 'gateway-feed' } = {}) {
    super();
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('feed 端口无效');
    this.host = host;
    this.port = port;
    this.reconnectMs = reconnectMs;
    this.name = name;
    this.socket = null;
    this.iface = null;
    this.closed = false;
    this.connected = false;
    this.attempt = 0;
    this._reconnectTimer = null;
  }

  start() {
    this.closed = false;
    this._connect();
    return this;
  }

  _connect() {
    if (this.closed) return;
    const socket = createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    const iface = createInterface({ input: socket, crlfDelay: Infinity });
    this.iface = iface;

    socket.on('connect', () => {
      this.connected = true;
      this.attempt = 0;
      this.emit('connect', { attempt: this.attempt });
    });
    iface.on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      let row;
      try {
        row = JSON.parse(text);
      } catch {
        this.emit('bad-line', text);
        return;
      }
      this.emit('row', row, text);
    });
    socket.on('error', (error) => this.emit('error', error));
    socket.on('close', () => {
      this.connected = false;
      this.emit('disconnect');
      if (!this.closed) this._scheduleReconnect();
    });
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    this.attempt += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, this.reconnectMs);
    this._reconnectTimer.unref?.();
  }

  /** 发送一条业务报文（对象或已序列化字符串）。返回是否已写入套接字。 */
  send(message) {
    if (!this.socket || !this.connected) return false;
    const line = typeof message === 'string' ? message : JSON.stringify(message);
    this.socket.write(`${line}\n`);
    return true;
  }

  /** 等待下一次连接建立（测试/模拟启动用）。 */
  async waitForConnect(timeoutMs = 3000) {
    if (this.connected) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('等待网关通道连接超时'));
      }, timeoutMs);
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.off('connect', onConnect);
      };
      this.once('connect', onConnect);
    });
  }

  close() {
    this.closed = true;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    try {
      this.iface?.close();
      this.socket?.destroy();
    } catch {
      /* ignore */
    }
    this.connected = false;
  }
}
