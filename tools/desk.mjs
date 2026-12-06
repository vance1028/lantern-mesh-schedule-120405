#!/usr/bin/env node
// 值班员可重复使用的节目入口 CLI：
//   node tools/desk.mjs night [--verbose] [--json var/night-report.json]
//       进程内启动全部台架，跑完整一晚的受理/下发/故障/换路/开播/回退模拟。
//   node tools/desk.mjs serve [--config site/desk.config.json] [--port 8787]
//       连接独立运行的接线台/灯/中继（先 npm run benches），提供 HTTP API 与值班面板。
//   node tools/desk.mjs --help

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { runNightScenario, closeNight } from '../lib/night-scenario.mjs';
import { createConfiguredService } from '../lib/desk-service.mjs';
import { startDeskHttp } from '../lib/http-server.mjs';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command, flags: {} };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith('--')) {
        opts.flags[key] = next;
        i += 1;
      } else {
        opts.flags[key] = true;
      }
    }
  }
  return opts;
}

function printNightReport(result) {
  const line = '─'.repeat(72);
  console.log(line);
  console.log('灯会水岸 · 同一晚节目送达与开播模拟报告');
  console.log(line);
  for (const entry of result.trace) {
    const tag = entry.phase === 'check-ok' ? '✔' : entry.phase === 'check-FAIL' ? '✘' : '·';
    console.log(`${tag} [${String(entry.atMs ?? '-').padStart(6)}ms] ${entry.phase} — ${entry.text}`);
  }
  console.log(line);
  console.log('逐项检查：');
  for (const c of result.checks) {
    console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : `  => ${c.detail}`}`);
  }
  console.log(line);
  const se = result.syncEast;
  if (se) {
    console.log(`east 组 night-3 开播偏差：名义 ${se.nominalGapMs}ms，保守上界 ${se.worstCaseGapMs}ms，合同容差 ${se.toleranceMs}ms，保证覆盖=${se.guaranteedWithin}`);
  }
  const sg = result.syncGuideEast;
  if (sg) console.log(`east 组回退 guide-1 偏差：名义 ${sg.nominalGapMs}ms，保守上界 ${sg.worstCaseGapMs}ms`);
  if (result.rr3) {
    console.log('换路来件 #3 裁定：', JSON.stringify({
      accepted: result.rr3.accepted,
      committedStartMs: result.rr3.committedStartMs,
      canReturnToPrevious: result.rr3.canReturnToPrevious,
      failures: result.rr3.failures?.map((f) => f.reason) ?? [],
    }));
  }
  if (result.error) console.log(`运行中断：${result.error.message}`);
  console.log(line);
  console.log(result.ok ? `结论：全部 ${result.checks.length} 项检查通过，当晚操作闭环。` : `结论：${result.checks.filter((c) => c.ok).length}/${result.checks.length} 项检查通过，见失败项。`);
}

async function cmdNight(flags) {
  const result = await runNightScenario({ verbose: Boolean(flags.verbose) });
  printNightReport(result);
  if (flags.json) {
    const outPath = resolve(flags.json === true ? 'var/night-report.json' : flags.json);
    await mkdir(dirname(outPath), { recursive: true });
    const { handles, ...report } = result;
    await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`报告已写入 ${outPath}`);
  }
  await closeNight(result.handles);
  return result.ok ? 0 : 1;
}

async function cmdServe(flags) {
  const configPath = resolve(flags.config ?? 'site/desk.config.json');
  const config = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(configPath, 'utf8')));
  const { service } = await createConfiguredService(config, { siteDir: resolve('site') });
  const port = Number(flags.port ?? config.http?.port ?? 8787);
  const server = await startDeskHttp(service, { port, host: config.http?.host ?? '127.0.0.1' });
  const address = server.address();
  console.log(JSON.stringify({ desk: true, http: `http://127.0.0.1:${address.port}`, config: configPath }));
  console.log('值班面板：浏览器打开上面的 http 地址；Ctrl+C 退出。');
  const shutdown = async () => {
    service.feed?.close();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // 周期性把计划摘要打到 stdout，便于无浏览器值守。
  setInterval(() => {
    const plan = service.plan();
    const ready = plan.options.filter((o) => o.feasible).map((o) => `${o.requestProgram}:${o.scopeLabel}@${o.startMs}`);
    console.log(JSON.stringify({ atMs: service.clock.nowMs, feasibleOptions: ready, relayEpoch: service.ledger.relayEpoch }));
  }, 15000).unref?.();
  return 0;
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(`用法：
  node tools/desk.mjs night [--verbose] [--json [path]]   跑完整一晚本地模拟（推荐首次运行）
  node tools/desk.mjs serve [--config site/desk.config.json] [--port 8787]
                                                          连接独立台架并启动值班 HTTP 服务
先启动台架：npm run benches（接线台 9870 / a1 9101 / a2 9102 / b1 9103 / 中继 9104）
`);
    return 0;
  }
  if (command === 'night') return cmdNight(flags);
  if (command === 'serve') return cmdServe(flags);
  throw new Error(`未知子命令：${command}`);
}

main().then((code) => process.exitCode = code ?? 0).catch((error) => {
  console.error(`值班台启动失败：${error.stack ?? error.message}`);
  process.exitCode = 1;
});
