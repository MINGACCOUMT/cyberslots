/**
 * RemoteCatalogFallbacks — 手机端会话运行时投影的目录兜底缓存（labels / models / thinking）。
 *
 * 多账号引擎（Antigravity）按账号槽位（`antigravity#slot` / `antigravity#active`）分桶隔离，
 * 多 Provider 会话引擎（Codex）按 `codex#provider:<id>` 分桶隔离，
 * 杜绝两个绑定不同账号槽或 Provider 的冷会话互相覆盖 `modelFallbacks` / `modelLabels` / `thinkingFallbacks`。
 */
import { antigravityAccountPoolSupported, type AntigravityAccountSlotId } from '@shared/antigravity';
import {
  buildCodexSessionProviderScope,
  engineSupportsSessionProviderSwitch,
  type SessionProviderScope,
} from '@shared/codexProvider';
import type { CodexConfigSnapshot, EngineId, PartialEngineMap, SessionMeta } from '@shared/types';

export type RemoteCatalogSlotScope = AntigravityAccountSlotId | 'active';
export type RemoteCatalogScope = RemoteCatalogSlotScope | `provider:${string}`;

export interface RemoteEffortFallback {
  efforts: string[];
  defaultEffort?: string;
}

/** 根据会话元信息推导远端目录缓存分桶键（Antigravity 按账号槽；Codex 按会话绑定的 Provider）。 */
export function resolveRemoteCatalogScope(
  meta: Pick<SessionMeta, 'engine' | 'antigravityAccountSlot' | 'codexProviderId'>,
): RemoteCatalogScope | undefined {
  if (antigravityAccountPoolSupported(meta.engine)) {
    return meta.antigravityAccountSlot ?? 'active';
  }
  if (engineSupportsSessionProviderSwitch(meta.engine)) {
    const pid = meta.codexProviderId?.trim();
    return `provider:${pid || 'default'}`;
  }
  return undefined;
}

function isProviderScope(slot: RemoteCatalogScope | undefined): slot is `provider:${string}` {
  return typeof slot === 'string' && slot.startsWith('provider:');
}

function scopeKey(engine: EngineId | string, slot?: RemoteCatalogScope): string {
  if (antigravityAccountPoolSupported(engine)) {
    return `${engine}#${slot ?? 'active'}`;
  }
  if (engineSupportsSessionProviderSwitch(engine) && isProviderScope(slot)) {
    return `${engine}#${slot}`;
  }
  return engine;
}

export class RemoteCatalogFallbacks {
  private readonly labels = new Map<string, Record<string, string>>();
  private readonly models = new Map<string, string[]>();
  private readonly thinking = new Map<string, RemoteEffortFallback>();
  private codexSnap: CodexConfigSnapshot | undefined;
  private codexActiveSig: string | undefined;
  private readonly codexProviderSigs = new Map<string, string>();
  private codexEpochSeq = 0;
  private readonly codexBucketEpochs = new Map<string, number>();
  private agyEpoch = 0;
  private agyGlobalEpoch = 0;
  private readonly agySlotEpochs = new Map<RemoteCatalogSlotScope, number>();

  private clearCodexBucket(scope: string): void {
    this.codexEpochSeq += 1;
    this.codexBucketEpochs.set(scope, this.codexEpochSeq);
    for (const key of [...this.labels.keys()]) {
      if (key === scope) this.labels.delete(key);
    }
    for (const key of [...this.models.keys()]) {
      if (key === scope) this.models.delete(key);
    }
    for (const key of [...this.thinking.keys()]) {
      if ((key.split('|', 1)[0] ?? '') === scope) this.thinking.delete(key);
    }
  }

  /** 读取 Codex 远端目录分桶失效代次（供异步水合防旧配置回写）。 */
  codexEpoch(scope?: RemoteCatalogScope): number {
    if (scope === undefined) return this.codexEpochSeq;
    const key = scopeKey('codex', scope);
    if (scope === 'provider:default') {
      return Math.max(this.codexBucketEpochs.get('codex') ?? 0, this.codexBucketEpochs.get(key) ?? 0);
    }
    return this.codexBucketEpochs.get(key) ?? 0;
  }

  setCodexSnapshot(snap: CodexConfigSnapshot | undefined): void {
    const prevActiveSig = this.codexActiveSig;
    const prevActiveId = this.codexSnap
      ? this.codexSnap.activeProvider?.trim() || 'openai'
      : undefined;
    const prevAuthSig = this.codexSnap
      ? JSON.stringify([this.codexSnap.authMode, this.codexSnap.requiresOpenaiAuth ?? null])
      : undefined;
    const nextAuthSig = snap
      ? JSON.stringify([snap.authMode, snap.requiresOpenaiAuth ?? null])
      : undefined;
    const nextProviderSigs = new Map<string, string>();
    for (const p of snap?.providers ?? []) {
      if (!p.id) continue;
      nextProviderSigs.set(
        p.id,
        JSON.stringify([
          p.baseUrl,
          p.wireApi,
          p.authKind ?? '',
          p.requiresOpenaiAuth ?? null,
          p.profileModel ?? '',
          p.profileEffort ?? '',
          p.profileCatalogRef ?? '',
          p.profileModels ?? [],
          p.ready ?? p.hasKey,
          p.invalidReason ?? '',
        ]),
      );
    }
    const activeId = snap?.activeProvider?.trim() || 'openai';
    const catalogModelsSig = (snap?.catalogModels ?? []).map((m) => [
      m.slug,
      m.displayName ?? '',
      m.isDefault ?? false,
      m.defaultEffort ?? '',
      m.efforts ?? [],
      m.contextWindow ?? null,
      m.inputModalities ?? [],
    ]);
    const nextActiveSig = snap
      ? JSON.stringify([
          activeId,
          snap.model ?? '',
          snap.reasoningEffort ?? '',
          snap.catalogRef ?? '',
          nextAuthSig ?? '',
          nextProviderSigs.get(activeId) ?? '',
          catalogModelsSig,
        ])
      : undefined;
    this.codexSnap = snap;
    this.codexActiveSig = nextActiveSig;
    if (prevActiveSig !== undefined && prevActiveSig !== nextActiveSig) {
      this.clearCodexBucket('codex');
      this.clearCodexBucket('codex#provider:default');
      if (prevActiveId) this.clearCodexBucket(`codex#provider:${prevActiveId}`);
      this.clearCodexBucket(`codex#provider:${activeId}`);
    }
    if (prevAuthSig !== undefined && prevAuthSig !== nextAuthSig) {
      this.clearCodexBucket('codex#provider:openai');
    }
    for (const [id, prevSig] of this.codexProviderSigs) {
      if (nextProviderSigs.get(id) !== prevSig) {
        this.clearCodexBucket(`codex#provider:${id}`);
      }
    }
    if (prevActiveSig !== undefined) {
      for (const id of nextProviderSigs.keys()) {
        if (!this.codexProviderSigs.has(id)) {
          this.clearCodexBucket(`codex#provider:${id}`);
        }
      }
    }
    this.codexProviderSigs.clear();
    for (const [id, sig] of nextProviderSigs) this.codexProviderSigs.set(id, sig);
  }

  codexProviderScopeFor(
    meta: Pick<SessionMeta, 'engine' | 'codexProviderId'>,
  ): SessionProviderScope | undefined {
    if (!engineSupportsSessionProviderSwitch(meta.engine)) return undefined;
    return buildCodexSessionProviderScope({
      snapshot: this.codexSnap,
      sessionProviderId: meta.codexProviderId,
    });
  }

  /** 读取 Antigravity 远端目录失效代次：传具体 `scope` 时仅响应全局失效或该作用域失效，不因无关槽位失效误杀在途水合。 */
  antigravityEpoch(scope?: RemoteCatalogSlotScope): number {
    if (scope === undefined) return this.agyEpoch;
    return Math.max(this.agyGlobalEpoch, this.agySlotEpochs.get(scope) ?? 0);
  }

  setLabels(engine: EngineId, labels: Record<string, string>, slot?: RemoteCatalogScope): void {
    const key = scopeKey(engine, slot);
    if (Object.keys(labels).length === 0) this.labels.delete(key);
    else this.labels.set(key, labels);
  }

  /** 仅展示名元数据（绝不用于 `models.available` 或 `thinking`）：Antigravity 单槽优先，缺项可按已知他槽展示名兜底以对齐桌面。 */
  getLabels(engine: EngineId, slot?: RemoteCatalogScope): Record<string, string> | undefined {
    const own = this.labels.get(scopeKey(engine, slot));
    if (own) {
      if (!antigravityAccountPoolSupported(engine)) return own;
    } else if (slot === 'provider:default') {
      return this.labels.get(engine);
    }
    if (!antigravityAccountPoolSupported(engine)) return own;
    let merged: Record<string, string> | undefined;
    for (const [k, v] of this.labels.entries()) {
      if (k !== 'antigravity' && !k.startsWith('antigravity#')) continue;
      if (!merged) merged = { ...v };
      else Object.assign(merged, v);
    }
    if (!merged) return own;
    if (own) Object.assign(merged, own);
    return merged;
  }

  setModels(engine: EngineId, models: string[], slot?: RemoteCatalogScope): void {
    const key = scopeKey(engine, slot);
    if (models.length === 0) this.models.delete(key);
    else this.models.set(key, models);
  }

  getModels(engine: EngineId, slot?: RemoteCatalogScope): string[] | undefined {
    const own = this.models.get(scopeKey(engine, slot));
    if (own) return own;
    if (slot === 'provider:default') return this.models.get(engine);
    return undefined;
  }

  hasCatalog(engine: EngineId, slot?: RemoteCatalogScope): boolean {
    const key = scopeKey(engine, slot);
    if ((this.models.get(key)?.length ?? 0) > 0) return true;
    if (slot === 'provider:default') return (this.models.get(engine)?.length ?? 0) > 0;
    return false;
  }

  setThinking(
    engine: string,
    modelId: string,
    efforts: string[],
    defaultEffort?: string,
    slot?: RemoteCatalogScope,
  ): void {
    const clean = [...new Set(efforts.filter((e) => e))];
    if (clean.length === 0) return;
    const key = `${scopeKey(engine, slot)}|${modelId}`;
    this.thinking.set(key, {
      efforts: clean,
      defaultEffort: defaultEffort && clean.includes(defaultEffort) ? defaultEffort : undefined,
    });
  }

  getThinking(
    engine: EngineId,
    modelId: string,
    fallbackModelId: string,
    slot?: RemoteCatalogScope,
  ): RemoteEffortFallback | undefined {
    const prefix = scopeKey(engine, slot);
    const direct =
      this.thinking.get(`${prefix}|${modelId}`) ?? this.thinking.get(`${prefix}|${fallbackModelId}`);
    if (direct) return direct;
    if (slot === 'provider:default') {
      return (
        this.thinking.get(`${engine}|${modelId}`) ??
        this.thinking.get(`${engine}|${fallbackModelId}`)
      );
    }
    return undefined;
  }

  /** 清理指定 Antigravity 作用域（数值槽同时清 active；`'active'` 仅清未绑槽；省略则清全槽）并推进对应失效代次。 */
  clearAntigravity(slot?: RemoteCatalogSlotScope): void {
    this.agyEpoch += 1;
    if (slot === undefined) {
      this.agyGlobalEpoch = this.agyEpoch;
    } else {
      this.agySlotEpochs.set(slot, this.agyEpoch);
      if (slot !== 'active') this.agySlotEpochs.set('active', this.agyEpoch);
    }
    const targets =
      slot === 'active'
        ? new Set(['antigravity#active'])
        : slot !== undefined
          ? new Set([`antigravity#${slot}`, 'antigravity#active'])
          : undefined;
    const matches = (key: string): boolean =>
      targets ? targets.has(key) : key === 'antigravity' || key.startsWith('antigravity#');
    for (const key of [...this.labels.keys()]) {
      if (matches(key)) this.labels.delete(key);
    }
    for (const key of [...this.models.keys()]) {
      if (matches(key)) this.models.delete(key);
    }
    for (const key of [...this.thinking.keys()]) {
      const scope = key.split('|', 1)[0] ?? '';
      if (matches(scope)) this.thinking.delete(key);
    }
  }
}

/** 更新单引擎 provider 映射（`fillOnly=true` 仅补空缺键，不冲掉已有运行时映射）。 */
export function applyModelProvidersPatch(
  table: PartialEngineMap<Record<string, string>>,
  engine: EngineId,
  providers: Record<string, string>,
  fillOnly = false,
): void {
  if (Object.keys(providers).length === 0) {
    if (!fillOnly) delete table[engine];
    return;
  }
  const existing = table[engine];
  table[engine] = fillOnly && existing ? { ...providers, ...existing } : providers;
}
