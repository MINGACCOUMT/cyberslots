// @vitest-environment jsdom
/**
 * useRaceAuditOverrideController 单元测试：
 *  - 受阻态（builder_running / builder_preparing）首次点击不进 3s 武装确认，只展开 guardOpen；
 *  - builder_preparing → builder_running 保持展开不闪退；
 *  - 停稳后（overrideBlockedReason 清除）自动收起提示并恢复常规 3s 二段确认；
 *  - raceId 切换自动复位。
 */
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RaceStage } from '@shared/race';
import type { RaceOverrideBlockedReason } from '@shared/raceViewModel';
import {
  useRaceAuditOverrideController,
  type RaceAuditOverrideConfirmOutcome,
  type UseRaceAuditOverrideControllerResult,
} from './useRaceAuditOverrideController';

describe('useRaceAuditOverrideController', () => {
  const roots: Root[] = [];

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  function mountController(initialProps: {
    raceId?: string;
    stage?: RaceStage;
    overrideBlockedReason?: RaceOverrideBlockedReason;
    review?: boolean;
    onConfirm: () => RaceAuditOverrideConfirmOutcome | Promise<RaceAuditOverrideConfirmOutcome>;
  }): {
    latest: () => UseRaceAuditOverrideControllerResult;
    rerender: (next: Partial<typeof initialProps>) => Promise<void>;
    renderSync: (next: Partial<typeof initialProps>) => void;
  } {
    let state = { raceId: 'r1', stage: 'repairing' as RaceStage, review: false, ...initialProps };
    let current!: UseRaceAuditOverrideControllerResult;
    function Harness(props: typeof state): null {
      current = useRaceAuditOverrideController({
        raceId: props.raceId,
        stage: props.stage,
        audit: { passed: false },
        delivered: false,
        review: props.review,
        canOverrideAudit: true,
        overrideBlockedReason: props.overrideBlockedReason,
        overrideConfirmMode: 'two-step-3s',
        onConfirm: props.onConfirm,
      });
      return null;
    }

    const div = document.createElement('div');
    document.body.appendChild(div);
    const root = createRoot(div);
    roots.push(root);
    act(() => {
      root.render(<Harness {...state} />);
    });

    return {
      latest: () => current,
      rerender: async (next) => {
        state = { ...state, ...next };
        await act(async () => {
          root.render(<Harness {...state} />);
        });
      },
      renderSync: (next) => {
        state = { ...state, ...next };
        flushSync(() => {
          root.render(<Harness {...state} />);
        });
      },
    };
  }

  it('受阻态点击仅展开提示且不武装；准备态升运行态保持展开；停稳后自动收起并恢复两步放行', async () => {
    const onConfirm = vi.fn();
    const h = mountController({
      overrideBlockedReason: 'builder_preparing',
      onConfirm,
    });

    expect(h.latest().isBlocked).toBe(true);
    expect(h.latest().guardOpen).toBe(false);
    expect(h.latest().armed).toBe(false);

    await act(async () => {
      h.latest().triggerOverride();
    });
    expect(h.latest().guardOpen).toBe(true);
    expect(h.latest().armed).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();

    // preparing → running 保持 guardOpen=true，原地露出停止修复按钮
    await h.rerender({ overrideBlockedReason: 'builder_running' });
    expect(h.latest().guardOpen).toBe(true);

    // builder 停稳（blocked 清除）→ guardOpen 自动收起，常规两步确认可用
    await h.rerender({ overrideBlockedReason: undefined });
    expect(h.latest().isBlocked).toBe(false);
    expect(h.latest().guardOpen).toBe(false);

    await act(async () => {
      h.latest().triggerOverride();
    });
    expect(h.latest().armed).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();

    await act(async () => {
      h.latest().triggerOverride();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('切换 raceId 时自动关闭 guardOpen 并复位', async () => {
    const onConfirm = vi.fn();
    const h = mountController({
      overrideBlockedReason: 'builder_running',
      onConfirm,
    });

    await act(async () => {
      h.latest().triggerOverride();
    });
    expect(h.latest().guardOpen).toBe(true);

    await h.rerender({ raceId: 'r2', overrideBlockedReason: 'builder_running' });
    expect(h.latest().guardOpen).toBe(false);
  });

  it('TOCTOU 被后端驳回（blocked）时自动展开同场 guardOpen；切场或切回重入的迟到回包不得误开（P2-2）', async () => {
    // 1) 同场异步返回 'blocked' → 自动展开 guardOpen
    let resolveSame!: (v: RaceAuditOverrideConfirmOutcome) => void;
    const h = mountController({
      raceId: 'r1',
      overrideBlockedReason: undefined,
      onConfirm: () =>
        new Promise<RaceAuditOverrideConfirmOutcome>((r) => {
          resolveSame = r;
        }),
    });

    await act(async () => {
      h.latest().triggerOverride();
    });
    expect(h.latest().armed).toBe(true);
    await act(async () => {
      h.latest().triggerOverride();
    });
    expect(h.latest().guardOpen).toBe(false);

    await act(async () => {
      resolveSame('blocked');
      await Promise.resolve();
    });
    // P1-1: store 刷新拉回新阻断状态后，guardOpen 无需再次点击即自动展开
    await h.rerender({ overrideBlockedReason: 'builder_running' });
    expect(h.latest().guardOpen).toBe(true);

    // 2) r1 在途 → 切到 r2（同为 blocked 状态）→ r1 迟到返回 'blocked'，不得展开 r2
    let resolveCross!: (v: RaceAuditOverrideConfirmOutcome) => void;
    const hCross = mountController({
      raceId: 'r1',
      overrideBlockedReason: undefined,
      onConfirm: () =>
        new Promise<RaceAuditOverrideConfirmOutcome>((r) => {
          resolveCross = r;
        }),
    });

    await act(async () => {
      hCross.latest().triggerOverride();
    });
    await act(async () => {
      hCross.latest().triggerOverride();
    });

    await hCross.rerender({ raceId: 'r2', overrideBlockedReason: 'builder_running' });
    expect(hCross.latest().guardOpen).toBe(false);

    await act(async () => {
      resolveCross('blocked');
      await Promise.resolve();
    });
    expect(hCross.latest().guardOpen).toBe(false);

    // 3) r1 在途 → 切到 r2 再切回 r1 → 原 r1 迟到回包因 contextGen 失效同样不得误开
    let resolveReenter!: (v: RaceAuditOverrideConfirmOutcome) => void;
    const hReenter = mountController({
      raceId: 'r1',
      overrideBlockedReason: undefined,
      onConfirm: () =>
        new Promise<RaceAuditOverrideConfirmOutcome>((r) => {
          resolveReenter = r;
        }),
    });

    await act(async () => {
      hReenter.latest().triggerOverride();
    });
    await act(async () => {
      hReenter.latest().triggerOverride();
    });

    await hReenter.rerender({ raceId: 'r2', overrideBlockedReason: 'builder_running' });
    await hReenter.rerender({ raceId: 'r1', overrideBlockedReason: 'builder_running' });
    expect(hReenter.latest().guardOpen).toBe(false);

    await act(async () => {
      resolveReenter('blocked');
      await Promise.resolve();
    });
    expect(hReenter.latest().guardOpen).toBe(false);

    // 4) P2: commit 阶段（flushSync + useLayoutEffect）已同步切换，passive useEffect 尚未冲刷前迟到回包也不得误开
    let resolveBeforePassive!: (v: RaceAuditOverrideConfirmOutcome) => void;
    const hFlush = mountController({
      raceId: 'r1',
      overrideBlockedReason: undefined,
      onConfirm: () =>
        new Promise<RaceAuditOverrideConfirmOutcome>((r) => {
          resolveBeforePassive = r;
        }),
    });

    await act(async () => {
      hFlush.latest().triggerOverride();
    });
    await act(async () => {
      hFlush.latest().triggerOverride();
    });

    hFlush.renderSync({ raceId: 'r2', overrideBlockedReason: 'builder_running' });
    resolveBeforePassive('blocked');
    await Promise.resolve();
    await Promise.resolve();
    await act(async () => {
      await Promise.resolve();
    });
    expect(hFlush.latest().guardOpen).toBe(false);
  });
});
