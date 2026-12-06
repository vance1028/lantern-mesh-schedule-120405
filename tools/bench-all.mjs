#!/usr/bin/env node
// 一键拉起全部现场台架（固定端口，与 site/desk.config.json 对应）：
//   接线台 NDJSON  9870  (tools/device-feed.mjs)
//   旧灯 a1 二进制 9101  (tools/offset-lamp.mjs)
//   新灯 a2 HTTP    9102  (tools/range-lamp.mjs)
//   新灯 b1 HTTP    9103  (tools/range-lamp.mjs)
//   中继空口 HTTP   9104  (tools/relay-link.mjs)
//
// 本进程的标准输入会把每行控制命令转发给所有台架：
//   restart / offline / online / clock <ms> / drop <from> <to> / restore <from> <to> / quit
// 不同台架只解释自己认识的命令（例如 clock/drop 仅中继识别）。
// 另开终端运行 `npm run desk -- serve` 即可接入值班 HTTP 面板。

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(await readFile(resolve(ROOT, 'site/desk.config.json'), 'utf8'));

const benches = [
  { name: 'feed', port: config.feed.port, args: ['tools/device-feed.mjs', String(config.feed.port), 'site/capture.ndjson'] },
  { name: 'a1-offset', port: config.lamps.a1.port, args: ['tools/offset-lamp.mjs', String(config.lamps.a1.port)] },
  { name: 'a2-range', port: config.lamps.a2.port, args: ['tools/range-lamp.mjs', String(config.lamps.a2.port)] },
  { name: 'b1-range', port: config.lamps.b1.port, args: ['tools/range-lamp.mjs', String(config.lamps.b1.port)] },
  { name: 'relay', port: config.relay.port, args: ['tools/relay-link.mjs', String(config.relay.port)] },
];

const children = [];
for (const bench of benches) {
  const child = spawn(process.execPath, bench.args, { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => process.stdout.write(`[${bench.name}] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[${bench.name}:err] ${chunk}`));
  child.on('exit', (code) => {
    process.stdout.write(`[${bench.name}] 退出 code=${code}\n`);
    if (code && code !== 0) shutdown(1);
  });
  children.push(child);
}

process.stdin.on('data', (chunk) => {
  for (const child of children) {
    try {
      child.stdin.write(chunk);
    } catch {
      /* 子进程已退出 */
    }
  }
});

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(code), 300).unref();
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.stdin.on('end', () => shutdown(0));

process.stdout.write(JSON.stringify({
  benches: Object.fromEntries(benches.map((b) => [b.name, `127.0.0.1:${b.port}`])),
  desk: 'npm run desk -- serve',
  controls: 'restart | offline | online | clock <ms> | drop <from> <to> | restore <from> <to> | quit',
}) + '\n');
