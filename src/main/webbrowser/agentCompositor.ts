/**
 * Agent 截图重拍的非侵入合成器刷新：仅对当前调用方可访问的目标 WCV 调原生 invalidate。
 */
import { canCallerAccessTab } from './webAgentGroupScope';
import type { WebGroup } from './webBrowserTypes';

export function invalidateAgentTab(
  g: WebGroup | undefined,
  callerSessionId: string,
  tabId: string,
): boolean {
  const tab = g?.tabs.find((candidate) => candidate.id === tabId && canCallerAccessTab(g, candidate, callerSessionId));
  const wc = tab?.view?.webContents;
  if (!wc || wc.isDestroyed()) return false;
  wc.invalidate();
  return true;
}
