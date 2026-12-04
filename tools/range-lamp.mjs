import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

const MAX_PART = 8192;

function storedRanges(present) {
  const value = [];
  let start = null;
  for (let index = 0; index <= present.length; index += 1) {
    if (present[index] && start === null) start = index;
    else if (!present[index] && start !== null) {
      value.push([start, index]);
      start = null;
    }
  }
  return value;
}

export function rangeLamp(port = 0) {
  const store = new Map();
  let boot = 4;
  let contact = true;

  const server = createServer(async (request, response) => {
    const answer = (code, data) => {
      response.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(data));
    };
    if (!contact) return answer(503, { boot, available: false });
    const match = /^\/slots\/([12])\/([0-9a-f]{64})$/.exec(request.url);
    if (!match) return answer(404, { boot, error: '未知存位或片段' });
    const [, slot, id] = match;
    const index = `${slot}/${id}`;
    const existing = store.get(index);

    function state(part) {
      if (!part) return { boot, slot: Number(slot), id, ranges: [], digest: null };
      const ranges = storedRanges(part.present);
      const complete = ranges.length === 1 && ranges[0][0] === 0 && ranges[0][1] === part.bytes.length;
      const digest = complete ? createHash('sha256').update(part.bytes).digest('hex') : null;
      return { boot, slot: Number(slot), id, ranges, digest, persistent: part.persistent };
    }

    if (request.method === 'GET') return answer(200, state(existing));
    if (request.method === 'DELETE') {
      store.delete(index);
      return answer(200, state());
    }
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(request.headers['content-range'] ?? '');
    if (request.method !== 'PUT' || !range) return answer(400, { boot, error: '报文没有可用的字节范围' });
    const [start, end, size] = range.slice(1).map(Number);
    if (!Number.isSafeInteger(size) || start > end || end >= size || size > MAX_PART) {
      return answer(400, { boot, error: '字节范围超出存位上限' });
    }
    const versionAtReceive = boot;
    const chunks = [];
    let count = 0;
    for await (const chunk of request) {
      count += chunk.length;
      if (count > end - start + 1) return answer(400, { boot, error: '帧体超出登记范围' });
      chunks.push(chunk);
    }
    if (boot !== versionAtReceive || !contact) return answer(409, { boot, error: '接收期间设备改变运行周期' });
    const current = store.get(index);
    if (!current && [...store.keys()].filter((key) => key.startsWith(`${slot}/`)).length >= 4) {
      return answer(409, { boot, error: '存位片段目录已满' });
    }
    if (count !== end - start + 1 || (current && current.bytes.length !== size)) {
      return answer(400, { boot, error: '实际字节数与设备登记不符' });
    }
    const received = Buffer.concat(chunks);
    const part = current ?? { bytes: Buffer.alloc(size), present: new Uint8Array(size), persistent: false };
    for (let i = start; i <= end; i += 1) {
      if (part.present[i] && part.bytes[i] !== received[i - start]) return answer(409, { ...state(part), error: '重叠字节不同' });
    }
    received.copy(part.bytes, start);
    part.present.fill(1, start, end + 1);
    const latest = state(part);
    if (latest.digest && latest.digest !== id) {
      store.delete(index);
      return answer(422, { ...state(), error: '完整片段与报名摘要不符' });
    }
    part.persistent ||= Boolean(latest.digest) && request.headers['x-flush'] === 'yes';
    store.set(index, part);
    return answer(200, { ...latest, persistent: part.persistent });
  });

  server.listen(port, '127.0.0.1');
  return {
    server,
    control(value) {
      if (value === 'offline') contact = false;
      else if (value === 'online') contact = true;
      else if (value === 'restart') {
        boot += 1;
        for (const [key, part] of store) if (!part.persistent) store.delete(key);
      } else throw new Error('无法识别的接线状态');
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const lamp = rangeLamp(Number(process.argv[2] ?? 0));
  lamp.server.on('listening', () => process.stdout.write(`${JSON.stringify({ port: lamp.server.address().port })}\n`));
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    if (line === 'quit') input.close();
    else {
      try { lamp.control(line); }
      catch (error) { process.stdout.write(`${JSON.stringify({ error: error.message })}\n`); }
    }
  });
  input.on('close', () => lamp.server.close());
}
