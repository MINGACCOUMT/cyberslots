/**
 * 双端共用「组内展开阶梯」单一真源回归（契约 202）。
 * 口径：默认 7 → +10（17）→ +15（32）→ 全展；下一次停靠点必须严格递增。
 */
import { describe, expect, it } from 'vitest';
import {
  GROUP_VISIBLE_ALL_STEP,
  GROUP_VISIBLE_DEFAULT,
  GROUP_VISIBLE_STEPS,
  groupVisibleLimitForStep,
  isSessionPinnedOpenInGroup,
  resolveNextGroupExpandJump,
} from './groupExpand';
import { resolveSessionActivity, type HostSidechatSummary } from './sessionActivity';

describe('groupExpand 阶梯口径', () => {
  it('默认 7、累计 7/17/32、全展步序 3', () => {
    expect(GROUP_VISIBLE_DEFAULT).toBe(7);
    expect([...GROUP_VISIBLE_STEPS]).toEqual([7, 17, 32]);
    expect(GROUP_VISIBLE_STEPS[1]! - GROUP_VISIBLE_STEPS[0]!).toBe(10);
    expect(GROUP_VISIBLE_STEPS[2]! - GROUP_VISIBLE_STEPS[1]!).toBe(15);
    expect(GROUP_VISIBLE_ALL_STEP).toBe(3);
  });
  it('步序 → 上限：0/1/2 取台阶，3 与越界一律全量', () => {
    expect(groupVisibleLimitForStep(0)).toBe(7);
    expect(groupVisibleLimitForStep(1)).toBe(17);
    expect(groupVisibleLimitForStep(2)).toBe(32);
    expect(groupVisibleLimitForStep(GROUP_VISIBLE_ALL_STEP)).toBe(Infinity);
    expect(groupVisibleLimitForStep(99)).toBe(Infinity);
  });

  it('resolveNextGroupExpandJump：无豁免按阶梯步进；有豁免跳过空档并按实际新露出条数计增量', () => {
    const hiddenWith = (total: number, exempted: Set<number>) => (limit: number): number => {
      let h = 0;
      for (let i = limit; i < total; i++) {
        if (!exempted.has(i)) h++;
      }
      return h;
    };

    // 40 条无豁免：7 → +10（剩 33）→ +15（剩 23）→ 全展（剩 8）
    const plain40 = hiddenWith(40, new Set());
    expect(resolveNextGroupExpandJump(7, plain40(7), plain40)).toEqual({
      nextStep: 1,
      nextLimit: 17,
      nextHiddenCount: 23,
      plannedInc: 10,
    });
    expect(resolveNextGroupExpandJump(17, plain40(17), plain40)).toEqual({
      nextStep: 2,
      nextLimit: 32,
      nextHiddenCount: 8,
      plannedInc: 15,
    });
    expect(resolveNextGroupExpandJump(32, plain40(32), plain40)).toEqual({
      nextStep: GROUP_VISIBLE_ALL_STEP,
      nextLimit: Infinity,
      nextHiddenCount: 0,
      plannedInc: 8,
    });
    // 非阶梯上限（如 reveal 设为 12）：下一档 17，实际新增 5
    expect(resolveNextGroupExpandJump(12, plain40(12), plain40)).toEqual({
      nextStep: 1,
      nextLimit: 17,
      nextHiddenCount: 23,
      plannedInc: 5,
    });

    // 20 条且索引 7..16 全豁免：step 1（17）不减少隐藏数，直接跳过到 32（展开剩余 3 条）
    const exempted10 = new Set(Array.from({ length: 10 }, (_, k) => 7 + k));
    const h20 = hiddenWith(20, exempted10);
    expect(h20(7)).toBe(3);
    expect(resolveNextGroupExpandJump(7, h20(7), h20)).toEqual({
      nextStep: 2,
      nextLimit: 32,
      nextHiddenCount: 0,
      plannedInc: 3,
    });

    // 40 条且索引 7..16 全豁免：跳过 17，直达 32，实际新露出 15 条（剩 23 条）
    const h40 = hiddenWith(40, exempted10);
    expect(resolveNextGroupExpandJump(7, h40(7), h40)).toEqual({
      nextStep: 2,
      nextLimit: 32,
      nextHiddenCount: 8,
      plannedInc: 15,
    });

    // 40 条且索引 7..9 豁免：停靠 17，实际新露出 7 条（而非虚报 10 条）
    const h40b = hiddenWith(40, new Set([7, 8, 9]));
    expect(resolveNextGroupExpandJump(7, h40b(7), h40b)).toEqual({
      nextStep: 1,
      nextLimit: 17,
      nextHiddenCount: 23,
      plannedInc: 7,
    });

    // 非阶梯上限 12 且 12..16 全豁免：17 档不减少隐藏数，直接跳过到 32（实际新露出 15 条，剩 8 条）
    const h40c = hiddenWith(40, new Set([12, 13, 14, 15, 16]));
    expect(resolveNextGroupExpandJump(12, h40c(12), h40c)).toEqual({
      nextStep: 2,
      nextLimit: 32,
      nextHiddenCount: 8,
      plannedInc: 15,
    });

    // currentLimit 超出所有台阶或为 Infinity：直落全展
    expect(resolveNextGroupExpandJump(40, 5, () => 0)).toEqual({
      nextStep: GROUP_VISIBLE_ALL_STEP,
      nextLimit: Infinity,
      nextHiddenCount: 0,
      plannedInc: 5,
    });
    expect(resolveNextGroupExpandJump(Infinity, 0, plain40)).toEqual({
      nextStep: GROUP_VISIBLE_ALL_STEP,
      nextLimit: Infinity,
      nextHiddenCount: 0,
      plannedInc: 0,
    });

    // 无隐藏项
    expect(resolveNextGroupExpandJump(7, 0, plain40)).toEqual({
      nextStep: GROUP_VISIBLE_ALL_STEP,
      nextLimit: Infinity,
      nextHiddenCount: 0,
      plannedInc: 0,
    });
  });
});

describe('isSessionPinnedOpenInGroup 双端豁免判据', () => {
  const sidechatUnread: HostSidechatSummary = {
    count: 1,
    hasAwaiting: false,
    hasRunning: false,
    hasError: false,
    hasUnread: true,
    active: false,
    hasAttentionOrUnread: true,
    priorityTargetId: 'sc-1',
    phase: 'unread',
  };

  it('活跃态（isRunning / isAwaiting / isInterrupted）豁免；error / starting 安静态不豁免', () => {
    expect(isSessionPinnedOpenInGroup({ status: 'running' }, resolveSessionActivity({ status: 'running' }))).toBe(true);
    expect(isSessionPinnedOpenInGroup({ status: 'awaiting' }, resolveSessionActivity({ status: 'awaiting' }))).toBe(true);
    expect(
      isSessionPinnedOpenInGroup(
        { status: 'idle', interrupted: { at: 1 } },
        resolveSessionActivity({ status: 'idle', interrupted: true }),
      ),
    ).toBe(true);
    expect(
      isSessionPinnedOpenInGroup(
        { status: 'starting', unread: false },
        resolveSessionActivity({ status: 'starting', bgActive: true }),
      ),
    ).toBe(true);
    expect(
      isSessionPinnedOpenInGroup(
        { status: 'starting', unread: true },
        resolveSessionActivity({ status: 'starting' }),
      ),
    ).toBe(false);
    expect(
      isSessionPinnedOpenInGroup(
        { status: 'error', unread: true },
        resolveSessionActivity({ status: 'error' }),
      ),
    ).toBe(false);
  });

  it('可见未读（含本体未读与 sidechatUnread）豁免；已被 locallyReadAt 覆盖或无未读则不豁免', () => {
    expect(
      isSessionPinnedOpenInGroup(
        { status: 'idle', unread: true, updatedAt: 200 },
        resolveSessionActivity({ status: 'idle' }),
      ),
    ).toBe(true);
    expect(
      isSessionPinnedOpenInGroup(
        { status: 'closed', unread: true, updatedAt: 200 },
        resolveSessionActivity({ status: 'closed' }),
      ),
    ).toBe(true);
    expect(
      isSessionPinnedOpenInGroup(
        { status: 'idle', unread: true, updatedAt: 200 },
        resolveSessionActivity({ status: 'idle' }),
        200,
      ),
    ).toBe(false);
    expect(
      isSessionPinnedOpenInGroup(
        { status: 'idle', unread: false, updatedAt: 200 },
        resolveSessionActivity({ status: 'idle', hostSidechat: sidechatUnread }),
      ),
    ).toBe(true);
    expect(
      isSessionPinnedOpenInGroup(
        { status: 'idle', unread: false, updatedAt: 200 },
        resolveSessionActivity({ status: 'idle' }),
      ),
    ).toBe(false);
    // 缺省 activity 时仅按 isSessionUnreadVisible 判未读。
    expect(isSessionPinnedOpenInGroup({ status: 'idle', unread: true })).toBe(true);
    expect(isSessionPinnedOpenInGroup({ status: 'idle', unread: false })).toBe(false);
  });
});
