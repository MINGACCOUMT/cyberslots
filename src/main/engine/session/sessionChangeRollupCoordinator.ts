/**
 * sessionChangeRollupCoordinator — 派生会话变更归属全生命周期协调器。
 *
 * 不依赖 RaceManager / XAgentService：只依据会话策略真源 `changesRollupToParent`
 * 与父会话有效工作区根做自动挂接、删除前吸纳、家族根解析与失效事件上卷，
 * 消除业务编排器对 Shadow Git 生命周期的侵入。
 */

import type { SessionMeta } from '@shared/types';
import type { SessionPolicy } from '@shared/sessionPolicy';
import { log } from '../../log/logger';
import { isSameWorkspacePath } from '../../workspace/workspacePaths';

export interface SessionChangeRollupHost {
  getSessionMeta(sessionId: string): SessionMeta | undefined;
  listSessionIds(): Iterable<string>;
  policyOf(meta: SessionMeta): SessionPolicy;
  effectiveWorkspaceRoots(meta: SessionMeta): readonly string[];
  readonly changes: {
    link(hostId: string, srcId: string, srcRoot: string): void;
    absorb(hostId: string, srcId: string, root?: string): void;
    linkedSessionIds?(hostId: string): string[];
  };
  readonly scanSettle: Map<string, Promise<void>>;
  emitChangesInvalidated?: (sessionId: string) => void;
  nowMs?: () => number;
  throttleMs?: number;
}

const DEFAULT_INVALIDATION_THROTTLE_MS = 250;

export class SessionChangeRollupCoordinator {
  private readonly invalidationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly linkedOnce = new Set<string>();

  constructor(private readonly host: SessionChangeRollupHost) {}

  /** 父会话有效工作区根是否命中派生会话 cwd（多根兼容，worktree 隔离目录不命中）。 */
  private matchesParentWorkspace(parent: SessionMeta, child: SessionMeta): boolean {
    if (!child.cwd) return false;
    const roots = this.host.effectiveWorkspaceRoots(parent);
    return roots.some((root) => isSameWorkspacePath(root, child.cwd));
  }

  private shouldRollup(meta: SessionMeta | undefined): meta is SessionMeta & { parentId: string } {
    if (!meta || !meta.parentId) return false;
    if (!this.host.policyOf(meta).changesRollupToParent) return false;
    const parent = this.host.getSessionMeta(meta.parentId);
    return !!parent && this.matchesParentWorkspace(parent, meta);
  }

  /** 单会话幂等挂接（满足策略 + 父会话同工作区根才挂；独立 worktree 自动跳过）。 */
  linkDerivedSession(sessionId: string): boolean {
    const meta = this.host.getSessionMeta(sessionId);
    if (!this.shouldRollup(meta)) return false;
    const key = `${meta.parentId}\u0000${sessionId}\u0000${meta.cwd}`;
    if (this.linkedOnce.has(key)) return false;
    this.host.changes.link(meta.parentId, sessionId, meta.cwd);
    this.linkedOnce.add(key);
    return true;
  }

  /** 新会话创建 / 启动加载 / 空闲补账前的全量幂等挂接扫描。 */
  autoLinkAll(): number {
    let linked = 0;
    for (const id of this.host.listSessionIds()) {
      if (this.linkDerivedSession(id)) linked += 1;
    }
    return linked;
  }

  /** 沿满足 `changesRollupToParent` 的 parentId 链向上追溯顶层宿主（visited 防环）。 */
  resolveChangeFamilyRoot(sessionId: string): string {
    let current = sessionId;
    const visited = new Set<string>();
    while (!visited.has(current)) {
      visited.add(current);
      const meta = this.host.getSessionMeta(current);
      if (!meta || !this.host.policyOf(meta).changesRollupToParent) break;
      const parentId = meta.parentId;
      if (!parentId || parentId === current || !this.host.getSessionMeta(parentId)) break;
      current = parentId;
    }
    return current;
  }

  /** 串行等待子会话在途变更扫描落定（scanSettle 链可能被后续扫描续接，循环到稳定）。 */
  private async awaitScanSettle(sessionId: string): Promise<void> {
    let prev: Promise<void> | undefined;
    let pending: Promise<void> | undefined;
    while ((pending = this.host.scanSettle.get(sessionId)) && pending !== prev) {
      prev = pending;
      await pending.catch(() => {});
    }
  }

  /** 删除前幂等吸纳：策略/工作区匹配时先等 scanSettle 落盘，再物理合并台账并移除旧 link。 */
  async absorbDerivedBeforeDelete(sessionId: string): Promise<void> {
    const meta = this.host.getSessionMeta(sessionId);
    if (!this.shouldRollup(meta)) {
      const parentId = meta?.parentId;
      if (meta && parentId && this.host.policyOf(meta).changesRollupToParent) {
        const parent = this.host.getSessionMeta(parentId);
        if (parent) {
          log.warn('changes', 'derived session cwd differs from host; skip change absorbing', {
            hostSessionId: parentId,
            sourceSessionId: sessionId,
            hostCwd: parent.cwd,
            sourceCwd: meta.cwd,
          });
        }
      }
      return;
    }
    const parentId = meta.parentId;
    await this.awaitScanSettle(sessionId);
    if (!this.host.getSessionMeta(sessionId) || !this.host.getSessionMeta(parentId)) return;
    this.host.changes.absorb(parentId, sessionId, meta.cwd);
  }

  /** 台账可见变化回调：上卷到家族根后按尾沿节流合并发布 `session.changesInvalidated`。 */
  onChangesVisible(sessionId: string): void {
    const root = this.resolveChangeFamilyRoot(sessionId);
    const existing = this.invalidationTimers.get(root);
    if (existing) clearTimeout(existing);
    const delay = this.host.throttleMs ?? DEFAULT_INVALIDATION_THROTTLE_MS;
    const timer = setTimeout(() => {
      this.invalidationTimers.delete(root);
      this.host.emitChangesInvalidated?.(root);
    }, delay);
    timer.unref?.();
    this.invalidationTimers.set(root, timer);
  }

  /** 测试/关闭收尾：清空待发失效定时器。 */
  dispose(): void {
    for (const timer of this.invalidationTimers.values()) clearTimeout(timer);
    this.invalidationTimers.clear();
  }
}
