/**
 * Agent 自签 HTTPS 的临时证书信任：绑定真实 agent WebTab + origin + fingerprint。
 * 不写全局设置；tab 关闭即失效，派生会话/端口/证书均互不继承。
 */
import type { WebGroup, WebTab } from './webBrowserTypes';
import { canCallerAccessTab } from './webAgentGroupScope';
import { httpsOriginOf, type AgentCertificateError, type AgentCertificateTrustResult, type AgentTabIdentity } from '../util/certificateTrust';

export { httpsOriginOf } from '../util/certificateTrust';
export type { AgentCertificateError, AgentCertificateTrustResult, AgentTabIdentity } from '../util/certificateTrust';

function certificateKey(origin: string, fingerprint: string): string {
  return `${origin}|${fingerprint}`;
}

export class AgentCertificateTrust {
  private readonly errors = new WeakMap<WebTab, AgentCertificateError>();
  private readonly trusted = new WeakMap<WebTab, Set<string>>();

  noteError(tab: WebTab, rawUrl: string, error: string, fingerprint: string): void {
    if (tab.owner !== 'agent') return;
    const origin = httpsOriginOf(rawUrl);
    if (!origin || !fingerprint.trim()) return;
    let host = '';
    try { host = new URL(rawUrl).hostname; } catch { /* origin already proved URL valid */ }
    this.errors.set(tab, {
      origin,
      host,
      fingerprint,
      error,
      retryUrl: tab.pendingUrl || rawUrl,
    });
  }

  clearError(tab: WebTab): void {
    this.errors.delete(tab);
  }

  isTrusted(tab: WebTab, rawUrl: string, fingerprint: string): boolean {
    if (tab.owner !== 'agent') return false;
    const origin = httpsOriginOf(rawUrl);
    return !!origin && this.trusted.get(tab)?.has(certificateKey(origin, fingerprint)) === true;
  }

  errorFor(
    g: WebGroup | undefined,
    callerSessionId: string,
    origin: string,
    identity: AgentTabIdentity,
  ): AgentCertificateError | undefined {
    if (!g || g.epoch !== identity.epoch) return undefined;
    for (const tab of g.tabs) {
      if (tab.id !== identity.tabId || tab.owner !== 'agent' || !canCallerAccessTab(g, tab, callerSessionId)) continue;
      const record = this.errors.get(tab);
      if (record?.origin === origin && tab.certError?.fingerprint === record.fingerprint) return { ...record };
    }
    return undefined;
  }

  trust(
    g: WebGroup | undefined,
    callerSessionId: string,
    origin: string,
    fingerprint: string,
    identity: AgentTabIdentity,
  ): AgentCertificateTrustResult {
    const record = this.errorFor(g, callerSessionId, origin, identity);
    if (!record) return { ok: false, reason: 'not-found' };
    if (record.fingerprint !== fingerprint) return { ok: false, reason: 'fingerprint-mismatch' };
    const tab = g!.tabs.find((candidate) =>
      candidate.id === identity.tabId
      && candidate.owner === 'agent'
      && canCallerAccessTab(g!, candidate, callerSessionId)
      && this.errors.get(candidate)?.origin === origin
      && candidate.certError?.fingerprint === fingerprint,
    );
    if (!tab) return { ok: false, reason: 'not-found' };
    const set = this.trusted.get(tab) ?? new Set<string>();
    set.add(certificateKey(origin, fingerprint));
    this.trusted.set(tab, set);
    return { ok: true, certificate: record };
  }
}
