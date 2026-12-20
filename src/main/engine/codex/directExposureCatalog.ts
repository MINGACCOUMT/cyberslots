/**
 * directExposureCatalog — codex 0.146+ 的 MCP 工具 Deferred 暴露补丁。
 *
 * 背景：codex core 对 MCP 工具默认走 tool_search 延迟发现（模型目录条目
 * supports_search_tool=true 时，MCP 工具不进 tools[]，只给一个 core 本地执行的
 * tool_search 元工具；模型搜到后以 type:'namespace' 容器下发，回程 function_call
 * 还要求带 namespace 字段）。第三方代理/模型链路（MiniMax Responses 直通 /
 * Kimi chat 转换）三个环节都不兼容：上游静默丢弃 tool_search/namespace 条目、
 * 三方模型不会发 tool_search_call、chat 协议没有 namespace 字段
 * → 模型永远看不见 MCP 工具（实测 deepseek 报「没有 MCP 工具」）。
 * 解法：catalog 模型 supports_search_tool=false 时 core 走
 * ToolExposure::Direct，MCP 工具以 namespace:mcp__<server> 容器直接进 tools[]
 * （core/src/tools/spec_plan.rs 闸口，v17 探针实证）。
 *
 * 做法：用户配置了 model_catalog_json 时，生成一份补丁副本（全部模型
 * supports_search_tool 显式置 false，含原本缺该字段的条目），写到
 * userData/codex-model-catalog.direct.json，并以 -c model_catalog_json=...
 * 覆盖注入。永不改写用户原 catalog 文件；内容相同不重写；任何失败降级为
 * 不补丁（log.warn + 返回 []），不阻塞引擎启动。
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type { CodexConfigSnapshot } from '@shared/types';
import { tomlScalar } from '../../extension/mcpProjection';
import { log } from '../../log/logger';
import { parseCodexDirectCatalogDoc } from './dialect/wireParse';

/** 补丁副本输出文件名（userData 下）。 */
export const DIRECT_CATALOG_FILENAME = 'codex-model-catalog.direct.json';

/** 生成补丁内容：每个模型条目 supports_search_tool 显式置 false，其余字段
 *  原样保留。返回 null = 目录不可解析（调用侧降级不补丁）。纯函数，可测。 */
export function buildDirectExposureCatalog(raw: string): string | null {
  let doc: unknown;
  try {
    doc = parseCodexDirectCatalogDoc(raw);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray((doc as { models?: unknown }).models)) return null;
  for (const m of (doc as { models: unknown[] }).models) {
    if (m && typeof m === 'object') (m as Record<string, unknown>).supports_search_tool = false;
  }
  return JSON.stringify(doc, null, 2);
}

export interface DirectCatalogArgsOptions {
  /** 显式覆盖目录路径引用（`null` 表示目标 provider 不使用顶层 `model_catalog_json`，直接返回 `[]`）。 */
  catalogRefOverride?: string | null;
  /** 按 `(providerId, srcPath)` 分片输出文件名，防止多 provider 并发会话互踩同一补丁文件。 */
  providerId?: string;
}

/** codex spawn 附加参数：用户配了 model_catalog_json 时返回
 *  ['-c', 'model_catalog_json=<补丁副本路径>']；未配置或任何失败时 []。
 *  调用侧只在确有 MCP 注入（browser/computer/注册表 args 非空）时调用。 */
export function codexDirectCatalogArgs(
  codexCfg: CodexConfigSnapshot,
  userDataDir: string,
  opts?: DirectCatalogArgsOptions,
): string[] {
  const ref = opts?.catalogRefOverride !== undefined ? (opts.catalogRefOverride ?? undefined) : codexCfg.catalogRef;
  if (!ref) return [];
  const srcPath =
    ref.startsWith('~/') || ref.startsWith('~\\')
      ? join(homedir(), ref.slice(2))
      : isAbsolute(ref)
        ? ref
        : join(codexCfg.home, ref);
  try {
    if (!existsSync(srcPath)) return [];
    const patched = buildDirectExposureCatalog(readFileSync(srcPath, 'utf8'));
    if (!patched) {
      log.warn('engine.codex', 'model catalog unparsable, direct-exposure patch skipped', { path: srcPath });
      return [];
    }
    let outName = DIRECT_CATALOG_FILENAME;
    if (opts?.providerId?.trim()) {
      const safePid = opts.providerId.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'provider';
      const hash = createHash('sha256').update(`${codexCfg.home}\0${safePid}\0${srcPath}`).digest('hex').slice(0, 12);
      outName = `codex-model-catalog.direct.${safePid}-${hash}.json`;
    }
    const outPath = join(userDataDir, outName);
    const prev = existsSync(outPath) ? readFileSync(outPath, 'utf8') : null;
    if (prev !== patched) {
      const tmpPath = `${outPath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmpPath, patched, 'utf8');
        renameSync(tmpPath, outPath);
      } catch (writeErr) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // ignore temp cleanup failure
        }
        throw writeErr;
      }
    }
    return ['-c', `model_catalog_json=${tomlScalar(outPath)}`];
  } catch (err) {
    log.warn('engine.codex', 'direct-exposure catalog patch failed', { path: srcPath }, err);
    return [];
  }
}
