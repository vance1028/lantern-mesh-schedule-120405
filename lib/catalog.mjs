// 节目资料目录：读取 site/<program>/<part>.bin，按合同登记长度并计算 SHA-256。
// 节目修订通过 replacement 片段产生新的摘要；未替换的片段摘要不变，
// 值班台可凭灯端核验证据沿用未变片段（见 planner/dispatcher）。

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_SITE_DIR = join(PROJECT_ROOT, 'site');

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export async function loadSite(siteDir = DEFAULT_SITE_DIR) {
  const contract = JSON.parse(await readFile(join(siteDir, 'contract.json'), 'utf8'));
  const requests = JSON.parse(await readFile(join(siteDir, 'desk-requests.json'), 'utf8'));
  const capturePath = join(siteDir, 'capture.ndjson');
  const programs = new Map();

  for (const [programId, partSizes] of Object.entries(contract.packages)) {
    const parts = new Map();
    for (const partName of ['intro', 'path']) {
      const file = join(siteDir, programId, `${partName}.bin`);
      const bytes = await readFile(file);
      const sha256 = sha256Hex(bytes);
      const expectedSize = partSizes[partName];
      if (expectedSize !== undefined && bytes.length !== expectedSize) {
        throw new Error(`资料长度与合同不符：${programId}/${partName} 实际 ${bytes.length}，合同 ${expectedSize}`);
      }
      parts.set(partName, { name: partName, size: bytes.length, sha256, bytes, file });
    }
    programs.set(programId, { id: programId, parts });
  }

  // 摘要 -> { programId, partName }，用于把灯端 range 回报的 digest 归回节目片段。
  const digestIndex = new Map();
  for (const program of programs.values()) {
    for (const part of program.parts.values()) {
      digestIndex.set(part.sha256, { programId: program.id, partName: part.name });
    }
  }

  return { siteDir, contract, requests, programs, digestIndex, capturePath };
}

/**
 * 构造节目修订：以 basedOn 节目为底，替换若干片段的字节。
 * 未替换片段保持同一 SHA-256（可沿用已核验写入），被替换片段获得新摘要。
 * 返回与 loadSite 相同形状的 program 对象（bytes 为 Buffer）。
 */
export function makeRevision(baseProgram, revisionId, replacements = {}) {
  const parts = new Map();
  const changed = [];
  for (const [name, part] of baseProgram.parts) {
    if (Object.prototype.hasOwnProperty.call(replacements, name)) {
      const bytes = Buffer.isBuffer(replacements[name]) ? replacements[name] : Buffer.from(replacements[name]);
      if (bytes.length === 0 || bytes.length > 8192) {
        throw new RangeError(`修订片段 ${name} 长度必须在 1..8192 字节之间`);
      }
      const next = { name, size: bytes.length, sha256: sha256Hex(bytes), bytes, revised: true };
      parts.set(name, next);
      changed.push(name);
    } else {
      parts.set(name, { ...part });
    }
  }
  return { id: revisionId, basedOn: baseProgram.id, parts, revision: true, changed };
}

export function programImage(program, partNames = ['intro', 'path']) {
  // 旧灯存位是“从起点连续写入”的字节流：按 parts 顺序拼接。
  return Buffer.concat(partNames.map((name) => program.parts.get(name).bytes));
}
