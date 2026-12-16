/**
 * codexModelProvider — 从 `<codexHome>/config.toml` 读取活跃 `model_provider`（缺省 `'openai'`）。
 *
 * 独立于 `engineConfigs.ts`（不依赖 electron 或子进程探测），供同步的 `codexCodec`
 * 合成 `session_meta` 与异步的 `CodexAdapter` 挽救旧库空 `model_provider` 索引行共用。
 */

import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as tomlParse } from 'smol-toml';

export const DEFAULT_CODEX_MODEL_PROVIDER = 'openai';

/** 从 TOML 原文解析顶层 `model_provider`（剥除 UTF-8 字节序标记；缺失、空串或解析失败回落 `'openai'`）。 */
export function parseCodexModelProvider(rawToml: string): string {
  try {
    const doc = tomlParse(rawToml.replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const provider = typeof doc.model_provider === 'string' ? doc.model_provider.trim() : '';
    return provider || DEFAULT_CODEX_MODEL_PROVIDER;
  } catch {
    return DEFAULT_CODEX_MODEL_PROVIDER;
  }
}

/** 同步读取 `<home>/config.toml` 的 `model_provider`（供同步 `NativeCodec.encode` 调用）。 */
export function readCodexModelProvider(home: string): string {
  const configPath = join(home, 'config.toml');
  if (!existsSync(configPath)) return DEFAULT_CODEX_MODEL_PROVIDER;
  try {
    return parseCodexModelProvider(readFileSync(configPath, 'utf8'));
  } catch {
    return DEFAULT_CODEX_MODEL_PROVIDER;
  }
}

/** 异步读取 `<home>/config.toml` 的 `model_provider`（供 `CodexAdapter.openThread` 恢复重试调用）。 */
export async function readCodexModelProviderAsync(home: string): Promise<string> {
  try {
    return parseCodexModelProvider(await readFile(join(home, 'config.toml'), 'utf8'));
  } catch {
    return DEFAULT_CODEX_MODEL_PROVIDER;
  }
}
