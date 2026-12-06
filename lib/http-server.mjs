// 值班台 HTTP 入口：JSON API + 单页值班面板（lib/dashboard.html）。
// 所有业务裁定仍在 DeskService/planner/ledger；HTTP 层只做编解码与路由。

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliverProgram } from './dispatcher.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function json(response, code, data) {
  const body = JSON.stringify(data, null, 2);
  response.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  response.end(body);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_048_576) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createDeskHttpServer(service, { dashboardPath = join(HERE, 'dashboard.html') } = {}) {
  let dashboardHtml = null;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const pathname = url.pathname;
    try {
      if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        if (!dashboardHtml) dashboardHtml = await readFile(dashboardPath, 'utf8');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(dashboardHtml);
        return;
      }

      if (pathname === '/api/health' && request.method === 'GET') {
        json(response, 200, { ok: true, nowMs: service.clock.nowMs, feedConnected: service.feed?.connected ?? false });
        return;
      }

      if (pathname === '/api/state' && request.method === 'GET') {
        json(response, 200, service.snapshot());
        return;
      }

      if (pathname === '/api/plan' && request.method === 'GET') {
        const decisions = url.searchParams.get('decisions');
        const parsed = decisions ? JSON.parse(decisions) : {};
        json(response, 200, service.plan(parsed));
        return;
      }

      if (pathname === '/api/plan' && request.method === 'POST') {
        const body = await readJson(request);
        json(response, 200, service.plan(body.decisions ?? {}));
        return;
      }

      if (pathname === '/api/clock' && request.method === 'POST') {
        const body = await readJson(request);
        if (!Number.isFinite(body.ms)) throw new Error('需要 {ms:number}');
        const now = service.setClock(body.ms, { reason: body.reason ?? 'http' });
        json(response, 200, { nowMs: now });
        return;
      }

      if (pathname === '/api/assess' && request.method === 'POST') {
        json(response, 200, await service.assess());
        return;
      }

      if (pathname === '/api/requests' && request.method === 'POST') {
        const body = await readJson(request);
        const rows = Array.isArray(body) ? body : Array.isArray(body.rows) ? body.rows : [body];
        const results = rows.map((row) => service.ingestRequest(row));
        json(response, 200, { accepted: results.length, results, plan: service.plan() });
        return;
      }

      if (pathname === '/api/deliver' && request.method === 'POST') {
        const body = await readJson(request);
        const result = await deliverProgram({
          contract: service.contract,
          catalog: service.catalog,
          ledger: service.ledger,
          relayClient: service.relay,
          relayHandle: service.relayControl ?? null,
          lampClients: { offset: service.offsetClients, ranges: service.rangeClients },
          programId: body.program,
          node: body.node,
          slot: body.slot,
          route: body.route,
          earliestMs: body.earliestMs ?? service.clock.nowMs,
          flush: body.flush ?? true,
          chunkSize: body.chunkSize ?? 1024,
          shuffle: body.shuffle ?? false,
          driveClock: service.relayControl != null,
        });
        json(response, 202, result);
        return;
      }

      if (pathname === '/api/cue' && request.method === 'POST') {
        const body = await readJson(request);
        const result = service.sendCue({
          node: body.node,
          program: body.program,
          scheduledMs: body.scheduledMs,
          latestEndMs: body.latestEndMs ?? null,
          boot: body.boot ?? null,
          force: body.force ?? false,
        });
        json(response, 202, result);
        return;
      }

      if (pathname === '/api/cancel' && request.method === 'POST') {
        const body = await readJson(request);
        const result = service.sendCancel({ node: body.node, program: body.program, reason: body.reason });
        json(response, 202, result);
        return;
      }

      const syncMatch = /^\/api\/sync\/([a-z]+)$/.exec(pathname);
      if (syncMatch && request.method === 'GET') {
        json(response, 200, service.checkSectionSync(syncMatch[1]));
        return;
      }

      const traceMatch = /^\/api\/trace\/([a-z0-9]+)$/.exec(pathname);
      if (traceMatch && request.method === 'GET') {
        const node = traceMatch[1];
        const snap = service.snapshot();
        const tree = service.ledger.fragmentTree()[node] ?? null;
        json(response, 200, {
          node,
          nowMs: service.clock.nowMs,
          boot: snap.ledger.boot[node] ?? null,
          lamp: tree,
          reports: snap.ledger.reports.filter((r) => r.device === node || r.data?.node === node),
          cues: snap.ledger.cues.filter((c) => c.node === node),
          plays: snap.ledger.plays.filter((p) => p.node === node),
          hops: snap.ledger.hopEvents.filter((e) => e.key?.endsWith(`→${node}`) || e.key?.startsWith(`${node}→`) || e.to === node || e.from === node),
          writes: snap.ledger.writes.filter((w) => w.node === node),
        });
        return;
      }

      json(response, 404, { error: `未知接口 ${request.method} ${pathname}` });
    } catch (error) {
      json(response, error.statusCode ?? 500, { error: error.message, stack: process.env.DESK_DEBUG ? error.stack : undefined });
    }
  });
  return server;
}

export function startDeskHttp(service, { port = 8787, host = '127.0.0.1' } = {}) {
  const server = createDeskHttpServer(service);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
