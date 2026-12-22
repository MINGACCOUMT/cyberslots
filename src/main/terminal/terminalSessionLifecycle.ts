/**
 * terminalSessionLifecycle — 会话删除时终端状态清理的薄接线。
 *
 * 把 domainBus 的结构化 `session.deleted` 订阅统一接到桌面/远程终端回收：
 * `TerminalService.disposeByOwner` 回收该会话 PTY/回放/Agent metadata，
 * `RemoteService.handleSessionDeleted` 清理远程附着与攒批输出。
 * `session.closed`（关闭 tab）不触发清理。
 */

import type { RemoteService } from '../remote/remoteService';
import type { TerminalService } from './TerminalService';

export interface TerminalSessionLifecycleEventBus {
  on(type: 'session.deleted', listener: (event: { sessionId: string }) => void): () => void;
}

export interface TerminalSessionLifecycleDeps {
  terminal: Pick<TerminalService, 'disposeByOwner'>;
  remote?: Pick<RemoteService, 'handleSessionDeleted'>;
}

export function attachTerminalSessionLifecycle(
  bus: TerminalSessionLifecycleEventBus,
  deps: TerminalSessionLifecycleDeps,
): () => void {
  return bus.on('session.deleted', ({ sessionId }) => {
    deps.terminal.disposeByOwner(sessionId);
    deps.remote?.handleSessionDeleted(sessionId);
  });
}
