/**
 * engineAuth — 认证状态三态正例谓词唯一真源（零依赖叶子，防 `domain/engine ↔ engines/index` 值环）。
 *
 * 硬规则：只有显式 `'chatgpt' | 'apikey'` 或 `loggedIn === true` 才算已认证；
 * `'unknown'` / `undefined` 绝不当作已认证，也绝不当作已确认未登录。
 */

export type CodexAuthMode = 'chatgpt' | 'apikey' | 'none' | 'unknown';
export type ClaudeAuthMethod = 'oauth' | 'apikey' | 'none' | 'unknown';
export type ProbeFreshnessState = 'fresh' | 'stale' | 'unknown' | 'checking';

export function isCodexAuthed(authMode: CodexAuthMode | undefined): boolean {
  return authMode === 'chatgpt' || authMode === 'apikey';
}

export function isClaudeAuthed(loggedIn: boolean | undefined): boolean {
  return loggedIn === true;
}
