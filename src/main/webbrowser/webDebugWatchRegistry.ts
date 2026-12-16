/**
 * webDebugWatchRegistry — 按渲染进程 `webContents.id` 维护 `webDebugWatch` 的订阅租约。
 *
 * 避免双宿主（主窗 Dock 与弹出窗）同时存在时，任意一侧卸载/关闭把另一侧仍在使用的
 * 调试采集关掉；并在观察者渲染进程销毁 / 崩溃 / 整页重载时自动释放全部关联租约。
 */

import type { WebContents } from 'electron';

export class WebDebugWatchRegistry {
  private readonly watchers = new Map<string, Set<number>>();
  private readonly senderLeases = new WeakMap<object, Map<string, Set<number>>>();
  private readonly observedWc = new WeakSet<object>();

  update(
    sessionId: string,
    on: boolean,
    watcherId = 0,
    sender?: WebContents,
    onEmptyAfterDestroy?: (sessionId: string) => void,
  ): boolean {
    let set = this.watchers.get(sessionId);
    if (on) {
      if (!set) {
        set = new Set<number>();
        this.watchers.set(sessionId, set);
      }
      set.add(watcherId);
      if (sender) {
        let bySession = this.senderLeases.get(sender);
        if (!bySession) {
          bySession = new Map<string, Set<number>>();
          this.senderLeases.set(sender, bySession);
        }
        let ids = bySession.get(sessionId);
        if (!ids) {
          ids = new Set<number>();
          bySession.set(sessionId, ids);
        }
        ids.add(watcherId);
        if (!this.observedWc.has(sender)) {
          this.observedWc.add(sender);
          const releaseAll = (): void => {
            const held = this.senderLeases.get(sender);
            if (!held) return;
            for (const [sid, leasedIds] of Array.from(held.entries())) {
              const activeIds = this.watchers.get(sid);
              if (!activeIds) continue;
              for (const id of leasedIds) activeIds.delete(id);
              if (activeIds.size === 0) {
                this.watchers.delete(sid);
                onEmptyAfterDestroy?.(sid);
              }
            }
            held.clear();
          };
          try {
            const onDestroyed = (): void => {
              this.observedWc.delete(sender);
              releaseAll();
            };
            sender.once('destroyed', onDestroyed);
            sender.on('render-process-gone', releaseAll);
            sender.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
              if (isMainFrame && !isInPlace) releaseAll();
            });
          } catch { /* test doubles may omit EventEmitter.once/on */ }
        }
      }
      return true;
    }
    if (sender) {
      const held = this.senderLeases.get(sender)?.get(sessionId);
      held?.delete(watcherId);
    }
    if (!set) return false;
    set.delete(watcherId);
    if (set.size === 0) {
      this.watchers.delete(sessionId);
      return false;
    }
    return true;
  }

  hasWatchers(sessionId: string): boolean {
    return (this.watchers.get(sessionId)?.size ?? 0) > 0;
  }

  clearSession(sessionId: string): void {
    this.watchers.delete(sessionId);
  }
}
