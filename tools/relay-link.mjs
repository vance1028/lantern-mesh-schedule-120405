import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

const edgeName = (from, to) => `${from}→${to}`;

export function relayLink(config, port = 0) {
  const links = new Map(config.edges.map((edge) => [edgeName(edge.from, edge.to), edge]));
  const groups = new Map();
  for (const [group, choices] of (config.sharedTransmitters ?? []).entries()) {
    for (const key of choices) groups.set(key, group);
  }
  const disabled = new Set();
  const jobs = new Map();
  const events = [];
  let now = 0;
  let epoch = 1;
  let sequence = 0;

  function emit(job, status, time) {
    const { id, key, offset, bytes, digest, originEpoch } = job;
    events.push({ seq: ++sequence, id, key, offset, bytes, digest, originEpoch, status, time });
  }

  const server = createServer(async (request, response) => {
    const send = (code, body) => {
      response.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body));
    };
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/relay/status') {
      const after = Number(url.searchParams.get('after') ?? 0);
      if (!Number.isSafeInteger(after) || after < 0 || after > sequence) return send(400, { error: '回报页游标有误' });
      return send(200, { epoch, now, disabled: [...disabled], events: events.filter((e) => e.seq > after) });
    }

    if (request.method !== 'POST' || url.pathname !== '/relay/burst') return send(404, { error: '未知链路操作' });
    const h = request.headers;
    const id = h['x-burst-id'];
    const key = edgeName(h['x-from'], h['x-to']);
    const offset = Number(h['x-offset']);
    const starts = Number(h['x-start-ms']);
    const requestEpoch = Number(h['x-epoch']);
    if (!id || id.length > 80 || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(starts)) {
      return send(400, { error: '缺少有效的传送标识、起点或现场时刻' });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 8192) return send(413, { error: '突发传送过长' });
      chunks.push(chunk);
    }
    if (!size) return send(400, { error: '突发传送没有内容' });
    const digest = createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
    if (requestEpoch !== epoch) return send(409, { epoch, error: '中继启动周期已更换' });
    const previous = jobs.get(id);
    if (previous) {
      if (previous.key !== key || previous.offset !== offset || previous.starts !== starts || previous.digest !== digest) {
        return send(409, { epoch, error: '发送编号与已登记的内容不一致' });
      }
      return send(200, previous);
    }
    if (!links.has(key) || disabled.has(key)) return send(409, { epoch, error: '链路没有开放' });
    const link = links.get(key);
    const ends = starts + Math.ceil(size * 1000 / link.bytesPerSec);
    if (starts < Math.max(now, link.windowMs[0]) || ends > link.windowMs[1]) {
      return send(409, { epoch, error: '发送超出可联系人时段' });
    }
    for (const active of jobs.values()) {
      if (!active.cancelled && starts < active.ends && active.starts < ends
          && (key === active.key || (groups.has(key) && groups.get(key) === groups.get(active.key)))) {
        return send(409, { epoch, error: '发射机在同一时段已受理另一突发' });
      }
    }
    const job = { id, key, offset, starts, ends, bytes: size, digest, originEpoch: epoch, cancelled: false, done: false };
    jobs.set(id, job);
    emit(job, 'accepted', now);
    return send(202, job);
  });
  server.listen(port, '127.0.0.1');

  function cut(match) {
    for (const item of jobs.values()) {
      if (!item.done && !item.cancelled && match(item)) {
        item.cancelled = true;
        emit(item, 'interrupted', now);
      }
    }
  }

  return {
    server,
    control(value) {
      const [kind, from, to] = value.split(' ');
      const key = edgeName(from, to);
      if (kind === 'clock' && /^\d{1,10}$/.test(from) && Number(from) >= now) {
        now = Number(from);
        for (const job of jobs.values()) {
          if (!job.cancelled && !job.done && job.ends <= now) {
            job.done = true;
            emit(job, 'sent', job.ends);
          }
        }
      } else if (kind === 'drop' && links.has(key)) {
        disabled.add(key);
        cut((job) => job.key === key);
      } else if (kind === 'restore' && links.has(key)) {
        disabled.delete(key);
      } else if (kind === 'restart') {
        cut(() => true);
        jobs.clear();
        epoch += 1;
      } else throw new Error('无法识别的中继操作');
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const config = JSON.parse(await readFile('site/contract.json', 'utf8'));
  const relay = relayLink(config, Number(process.argv[2] ?? 0));
  relay.server.on('listening', () => process.stdout.write(`${JSON.stringify({ port: relay.server.address().port })}\n`));
  const controls = createInterface({ input: process.stdin, crlfDelay: Infinity });
  controls.on('line', (value) => {
    if (value === 'quit') controls.close();
    else {
      try { relay.control(value); }
      catch (error) { process.stdout.write(`${JSON.stringify({ error: error.message })}\n`); }
    }
  });
  controls.on('close', () => relay.server.close());
}
