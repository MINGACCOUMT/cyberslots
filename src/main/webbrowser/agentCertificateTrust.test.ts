import { describe, expect, it } from 'vitest';

import { AgentCertificateTrust, httpsOriginOf } from './agentCertificateTrust';
import type { WebGroup, WebTab } from './webBrowserTypes';

function agentTab(sessionId: string): WebTab {
  return {
    id: `tab-${sessionId}`,
    owner: 'agent',
    sessionId,
    certError: { host: 'localhost', fingerprint: 'fp-old' },
    pendingUrl: 'https://localhost:9531/app',
  } as WebTab;
}

function group(tabs: WebTab[]): WebGroup {
  return { sessionId: 'parent', epoch: 1, tabs } as WebGroup;
}

function identity(tab: WebTab) {
  return { epoch: 1, tabId: tab.id };
}

describe('AgentCertificateTrust 会话/origin/指纹隔离', () => {
  it('只信任当前 agent tab 当前 origin 的当前指纹（变异点：按 host 全局放行或省略 owner → 红）', () => {
    const trust = new AgentCertificateTrust();
    const tab = agentTab('child');
    tab.certError = { host: 'localhost', fingerprint: 'fp-new' };
    const g = group([tab]);
    trust.noteError(tab, 'https://localhost:9531/app', 'ERR_CERT_AUTHORITY_INVALID', 'fp-new');

    expect(trust.errorFor(g, 'child', 'https://localhost:9531', identity(tab))).toMatchObject({
      origin: 'https://localhost:9531',
      fingerprint: 'fp-new',
      retryUrl: 'https://localhost:9531/app',
    });
    expect(trust.errorFor(g, 'sibling', 'https://localhost:9531', identity(tab))).toBeUndefined();
    expect(trust.errorFor(g, 'child', 'https://localhost:9532', identity(tab))).toBeUndefined();
    expect(trust.trust(g, 'child', 'https://localhost:9531', 'fp-old', identity(tab))).toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    expect(trust.isTrusted(tab, 'https://localhost:9531/app', 'fp-old')).toBe(false);

    expect(trust.trust(g, 'child', 'https://localhost:9531', 'fp-new', identity(tab))).toMatchObject({ ok: true });
    expect(trust.isTrusted(tab, 'https://localhost:9531/app', 'fp-new')).toBe(true);
    expect(trust.isTrusted(tab, 'https://localhost:9532/app', 'fp-new')).toBe(false);
    expect(trust.isTrusted(tab, 'https://localhost:9531/app', 'fp-old')).toBe(false);
  });

  it('兄弟派生 tab 不共享信任；user tab 不记录；清错误后不得再信任（变异点：按组共享或弱引用改全局 Map → 红）', () => {
    const trust = new AgentCertificateTrust();
    const first = agentTab('child-1');
    const second = agentTab('child-2');
    first.certError = { host: 'localhost', fingerprint: 'fp-first' };
    second.certError = { host: 'localhost', fingerprint: 'fp-second' };
    const user = { id: 'user', owner: 'user', sessionId: '' } as WebTab;
    const g = group([first, second, user]);
    trust.noteError(first, 'https://localhost:9531/app', 'cert', 'fp-first');
    trust.noteError(second, 'https://localhost:9531/app', 'cert', 'fp-second');
    trust.noteError(user, 'https://localhost:9531/user', 'cert', 'fp-new');

    expect(trust.errorFor(g, 'child-2', 'https://localhost:9531', identity(second))).toMatchObject({ fingerprint: 'fp-second' });
    expect(trust.trust(g, 'child-1', 'https://localhost:9531', 'fp-first', identity(first))).toMatchObject({ ok: true });
    expect(trust.trust(g, 'child-2', 'https://localhost:9531', 'fp-second', identity(second))).toMatchObject({ ok: true });
    expect(trust.isTrusted(first, 'https://localhost:9531/app', 'fp-first')).toBe(true);
    expect(trust.isTrusted(first, 'https://localhost:9531/app', 'fp-second')).toBe(false);
    expect(trust.isTrusted(second, 'https://localhost:9531/app', 'fp-second')).toBe(true);
    expect(trust.isTrusted(second, 'https://localhost:9531/app', 'fp-first')).toBe(false);
    expect(trust.isTrusted(user, 'https://localhost:9531/user', 'fp-new')).toBe(false);
    expect(trust.errorFor(g, 'parent', 'https://localhost:9531', identity(first))).toBeUndefined();

    trust.clearError(first);
    expect(trust.trust(g, 'child-1', 'https://localhost:9531', 'fp-first', identity(first))).toEqual({ ok: false, reason: 'not-found' });
  });

  it('origin 只接受 https 并保留非默认端口', () => {
    expect(httpsOriginOf('https://localhost:9531/a?x=1')).toBe('https://localhost:9531');
    expect(httpsOriginOf('http://localhost:9531/a')).toBe('');
    expect(httpsOriginOf('not a url')).toBe('');
  });
});
