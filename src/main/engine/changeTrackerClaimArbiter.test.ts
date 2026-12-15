import { describe, expect, it } from 'vitest';

import {
  arbitrateTurnScanCandidate,
  collectLinkedDescendants,
  countActiveFamilyMembers,
  isOtherChangeSession,
} from './changeTrackerClaimArbiter';

describe('changeTrackerClaimArbiter', () => {
  it('同家族判据：宿主 ↔ Builder ↔ XAgent 不算他方，独立/已归档会话才是他方', () => {
    const rootFor = (id: string): string | undefined => {
      if (id === 'host') return 'host';
      if (id === 'builder' || id === 'xagent') return 'host';
      return id;
    };
    expect(isOtherChangeSession('host', 'builder', rootFor)).toBe(false);
    expect(isOtherChangeSession('builder', 'xagent', rootFor)).toBe(false);
    expect(isOtherChangeSession('host', 'other', rootFor)).toBe(true);
    expect(isOtherChangeSession('host', 'builder', rootFor, () => true)).toBe(false);
    expect(isOtherChangeSession('host', 'other', rootFor, (id) => id === 'other')).toBe(false);
    expect(isOtherChangeSession('host', 'host', rootFor)).toBe(false);
  });

  it('家族去重计数：同家族多个成员计 1，独立活跃会话计 2', () => {
    const rootFor = (id: string): string | undefined => (id === 'child' ? 'host' : id);
    expect(countActiveFamilyMembers(new Set(['host', 'child']), 'host', undefined, rootFor)).toBe(1);
    expect(countActiveFamilyMembers(new Set(['other', 'child']), 'host', undefined, rootFor)).toBe(2);
    expect(
      countActiveFamilyMembers(new Set(['host', 'other', 'archived']), 'host', (id) => id === 'archived', rootFor),
    ).toBe(2);
    expect(countActiveFamilyMembers(new Set(['host']), 'host', () => true, rootFor)).toBe(1);
  });

  it('递归 linked 子图 BFS 展开任意深度并防环，排除宿主自身', () => {
    const links = new Map<string, Map<string, string>>([
      ['host', new Map([['builder', '/repo'], ['builder2', '/repo2']])],
      ['builder', new Map([['xagent', '/repo']])],
      ['xagent', new Map([['host', '/repo']])],
    ]);
    const entries = collectLinkedDescendants('host', (id) => links.get(id));
    expect(entries.map(([id]) => id)).toEqual(['builder', 'builder2', 'xagent']);
    expect(entries[2]).toEqual(['xagent', '/repo']);
  });

  it('实时仲裁优先级：E2 > 工具级强 E3 > 聚合具名 E3 > E4', () => {
    const base = {
      inEventFiles: false,
      allowUnattributed: true,
      isBookkeeping: false,
      toolNamedMatch: false,
      timesInToolWindowRange: false,
      turnNamedMatch: false,
      timesInTurnWindows: true,
      windowOfOther: false,
      claimedByOther: false,
      ledgeredByOther: false,
    };
    expect(arbitrateTurnScanCandidate({ ...base, inEventFiles: true }).disposition).toBe('event');
    expect(
      arbitrateTurnScanCandidate({
        ...base,
        toolNamedMatch: true,
        timesInToolWindowRange: true,
        windowOfOther: true,
        ledgeredByOther: true,
      }),
    ).toMatchObject({ disposition: 'mine', tier: 'E3', strong: true });
    expect(
      arbitrateTurnScanCandidate({
        ...base,
        toolNamedMatch: true,
        timesInToolWindowRange: true,
        claimedByOther: true,
      }).disposition,
    ).toBe('skip');
    // 整回合聚合具名（无具体工具键）仍需保守避让并发 windowOfOther，仅进疑似/审计轨；
    // 只有工具级强 E3 才不受 windowOfOther 压制。
    expect(
      arbitrateTurnScanCandidate({
        ...base,
        turnNamedMatch: true,
        windowOfOther: true,
      }),
    ).toMatchObject({ disposition: 'suspect', tier: 'E4' });
    expect(
      arbitrateTurnScanCandidate({
        ...base,
        turnNamedMatch: true,
      }),
    ).toMatchObject({ disposition: 'mine', tier: 'E3' });
    expect(
      arbitrateTurnScanCandidate({
        ...base,
        turnNamedMatch: true,
        ledgeredByOther: true,
      }).disposition,
    ).toBe('suspect');
    expect(arbitrateTurnScanCandidate({ ...base, windowOfOther: true })).toMatchObject({
      disposition: 'suspect',
      tier: 'E4',
    });
    expect(arbitrateTurnScanCandidate({ ...base, claimedByOther: true }).disposition).toBe('skip');
    expect(
      arbitrateTurnScanCandidate({ ...base, allowUnattributed: false }).disposition,
    ).toBe('skip');
  });
});
