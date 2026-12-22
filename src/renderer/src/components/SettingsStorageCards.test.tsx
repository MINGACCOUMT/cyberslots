// @vitest-environment jsdom
/**
 * StorageUsageCard 组件单测：
 *   1) 「清理已归档快照」「压缩快照库」在部分失败 / 低磁盘跳过时展示告警或错误色，不再一律绿字或静默吞错；
 *   2) 「按仓管理」加载失败展示错误与重试按钮；
 *   3) 活跃仓库二次确认展示明确风险提示与「取消」按钮，确认删除后触发重扫并刷新列表；
 *   4) 删仓失败展示剥离前缀后的真实错误并复位确认态；卸载后在途请求不触发异常。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShadowRepoInfo, StorageUsage } from '@shared/ipc';
import { setI18nLang } from '../i18nLang';
import { useLayerEscape } from '../layers/useLayerEscape';
import { ESCAPE_PRIORITY } from '../layers/zIndex';
import { StorageUsageCard } from './SettingsStorageCards';

let container: HTMLDivElement;
let root: Root;

const sampleUsage: StorageUsage = {
  total: 1024 * 1024 * 100,
  computedAt: Date.now(),
  categories: [
    { id: 'shadow', bytes: 1024 * 1024 * 80 },
    { id: 'messages', bytes: 1024 * 1024 * 20 },
  ],
};

const sampleRepos: ShadowRepoInfo[] = [
  {
    name: 'a'.repeat(40),
    root: '/work/active-repo',
    bytes: 50 * 1024 * 1024,
    activeSessions: 2,
    archivedSessions: 1,
    status: 'active',
  },
  {
    name: 'b'.repeat(40),
    root: null,
    bytes: 10 * 1024 * 1024,
    activeSessions: 0,
    archivedSessions: 0,
    status: 'orphan',
  },
];

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function findButton(text: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!btn) throw new Error(`button not found: ${text}`);
  return btn;
}

beforeEach(() => {
  setI18nLang('zh');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  setI18nLang('zh');
  vi.restoreAllMocks();
});

describe('StorageUsageCard — 影子快照清理与按仓管理', () => {
  it('按仓管理支持错误重试、活跃仓二次确认风险提示与取消、确认删仓联动重扫', async () => {
    const storageUsageGet = vi.fn(async () => sampleUsage);
    const storageShadowRepos = vi
      .fn<() => Promise<ShadowRepoInfo[]>>()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'storage:shadow-repos': disk busy"))
      .mockResolvedValue(sampleRepos);
    const storageShadowDestroyRepo = vi.fn(async () => ({ freedBytes: 50 * 1024 * 1024 }));
    window.cyberslots = {
      storageUsageGet,
      storageShadowRepos,
      storageShadowDestroyRepo,
      storageShadowClean: vi.fn(async () => ({ removedRepos: 0, removedTmpPacks: 0, freedBytes: 0 })),
      storageShadowGc: vi.fn(async () => ({ repos: 0, beforeBytes: 0, afterBytes: 0 })),
      storageShadowPruneArchived: vi.fn(async () => ({ repos: 0, beforeBytes: 0, afterBytes: 0 })),
    } as never;

    act(() => {
      root.render(<StorageUsageCard />);
    });
    await flush();

    // 1. 首次展开加载失败显示错误与重试按钮
    act(() => {
      findButton('按仓管理').click();
    });
    await flush();
    expect(container.textContent).toContain('加载快照仓库列表失败：disk busy');

    // 2. 重试成功展示仓库列表
    act(() => {
      findButton('重试').click();
    });
    await flush();
    expect(container.textContent).toContain('active-repo');
    expect(container.textContent).toContain('孤儿仓库');

    const manageButton = findButton('收起明细');
    const activeTitle = [...container.querySelectorAll('div')].find((el) => el.textContent === 'active-repo');
    const messagesCategory = [...container.querySelectorAll('span')].find((el) => el.textContent === '会话消息');
    expect(activeTitle).toBeTruthy();
    expect(messagesCategory).toBeTruthy();
    expect(manageButton.compareDocumentPosition(activeTitle!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(activeTitle!.compareDocumentPosition(messagesCategory!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const repoSize = [...container.querySelectorAll('span')].find((el) => el.textContent === '50.0 MB');
    expect(repoSize).toBeTruthy();
    expect(repoSize!.parentElement?.className).toContain('items-baseline');
    expect(repoSize!.className).toContain('leading-6');

    // 3. 点活跃仓「清除」进入二次确认：显示活跃风险提示与「取消」按钮
    const clearButtons = [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '清除');
    expect(clearButtons.length).toBe(2);
    act(() => {
      clearButtons[0]!.click();
    });
    expect(container.textContent).toContain('将清除 2 个活跃会话的变更对比与回退快照');
    expect(findButton('取消')).toBeTruthy();

    // 点取消恢复原状
    act(() => {
      findButton('取消').click();
    });
    expect(container.textContent).not.toContain('将清除 2 个活跃会话的变更对比与回退快照');

    // 4. 再次点击「清除」→「确认清除」触发删仓并重扫
    act(() => {
      [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '清除')[0]!.click();
    });
    act(() => {
      findButton('确认清除').click();
    });
    await flush();

    expect(storageShadowDestroyRepo).toHaveBeenCalledWith('a'.repeat(40));
    expect(storageUsageGet).toHaveBeenCalledWith(true);
    expect(storageShadowRepos).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('已清除该仓库快照，释放');
  });

  it('低磁盘跳过与失败异常分别展示告警色（text-warn）与错误色（text-err）', async () => {
    window.cyberslots = {
      storageUsageGet: vi.fn(async () => sampleUsage),
      storageShadowRepos: vi.fn(async () => sampleRepos),
      storageShadowDestroyRepo: vi.fn(async () => {
        throw new Error("Error invoking remote method 'storage:shadow-destroy-repo': active turn running");
      }),
      storageShadowClean: vi.fn(async () => ({ removedRepos: 0, removedTmpPacks: 0, freedBytes: 0 })),
      storageShadowGc: vi.fn(async () => ({
        repos: 1,
        beforeBytes: 2048,
        afterBytes: 1024,
        skippedLowDiskRepos: 2,
      })),
      storageShadowPruneArchived: vi.fn(async () => ({
        repos: 0,
        beforeBytes: 0,
        afterBytes: 0,
        failedRepos: 1,
      })),
    } as never;

    act(() => {
      root.render(<StorageUsageCard />);
    });
    await flush();

    // 1. 压缩低磁盘部分跳过 → warn 色
    act(() => {
      findButton('压缩快照库').click();
    });
    await flush();
    expect(container.querySelector('.text-warn')?.textContent).toContain('2 个仓库因磁盘空间不足跳过');

    // 2. 清理归档全失败 → err 色
    act(() => {
      findButton('清理已归档快照').click();
    });
    await flush();
    expect(container.querySelector('.text-err')?.textContent).toContain('1 个仓库失败已跳过');

    // 3. 删仓抛错 → 展示错误并复位确认态
    act(() => {
      findButton('按仓管理').click();
    });
    await flush();
    act(() => {
      [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '清除')[0]!.click();
    });
    act(() => {
      findButton('确认清除').click();
    });
    await flush();
    expect(container.querySelector('.text-err')?.textContent).toContain('操作失败：active turn running');
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.trim() === '确认清除')).toBe(false);
  });

  it('首次扫描失败不吞错且重扫清除；仅 shadow 分类消失时保留反馈并自动收起明细；PartialFull 分支生效；卸载后在途 Promise 不异常', async () => {
    // 真实场景：删空最后一个影子仓后 total 仍 >0（仍有 messages 分类），仅 shadow 分类消失，真正命中自动收起分支
    const noShadowUsage: StorageUsage = {
      total: 1024 * 1024 * 20,
      computedAt: Date.now(),
      categories: [{ id: 'messages', bytes: 1024 * 1024 * 20 }],
    };
    let resolveLateUsage!: (u: StorageUsage) => void;
    const storageUsageGet = vi
      .fn<() => Promise<StorageUsage>>()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'storage:usage-get': io error"))
      .mockResolvedValueOnce(sampleUsage)
      .mockResolvedValueOnce(sampleUsage)
      .mockResolvedValueOnce(noShadowUsage)
      .mockImplementationOnce(
        () =>
          new Promise<StorageUsage>((r) => {
            resolveLateUsage = r;
          }),
      );
    window.cyberslots = {
      storageUsageGet,
      storageShadowRepos: vi.fn(async () => [sampleRepos[1]!]),
      storageShadowDestroyRepo: vi.fn(async () => ({ freedBytes: 10 * 1024 * 1024 })),
      storageShadowClean: vi.fn(async () => ({ removedRepos: 0, removedTmpPacks: 0, freedBytes: 0 })),
      storageShadowGc: vi.fn(async () => ({
        repos: 1,
        beforeBytes: 2048,
        afterBytes: 1024,
        failedRepos: 1,
        skippedLowDiskRepos: 2,
      })),
      storageShadowPruneArchived: vi.fn(async () => ({ repos: 0, beforeBytes: 0, afterBytes: 0 })),
    } as never;

    act(() => {
      root.render(<StorageUsageCard />);
    });
    await flush();

    // 1. 首次扫描失败（usage === null）必须渲染红色错误，不可吞错
    expect(container.querySelector('.text-err')?.textContent).toContain('操作失败：io error');

    // 2. 点击重新扫描成功后旧扫描错误必须清除
    act(() => {
      findButton('重新扫描').click();
    });
    await flush();
    expect(container.querySelector('.text-err')).toBeNull();
    expect(container.textContent).toContain('影子快照');

    // 3. failedRepos > 0 && skippedLowDiskRepos > 0（PartialFull 分支）
    act(() => {
      findButton('压缩快照库').click();
    });
    await flush();
    expect(container.querySelector('.text-warn')?.textContent).toContain('1 个失败');
    expect(container.querySelector('.text-warn')?.textContent).toContain('2 个因空间不足跳过');

    // 4. 删空最后一仓（total > 0 但仅 shadow 分类消失）：操作反馈保留且明细面板自动收起不卡死
    act(() => {
      findButton('按仓管理').click();
    });
    await flush();
    act(() => {
      findButton('清除').click();
    });
    act(() => {
      findButton('确认清除').click();
    });
    await flush();
    expect(container.textContent).toContain('已清除该仓库快照，释放');
    expect(container.textContent).not.toContain('当前没有影子仓库');
    expect(container.textContent).not.toContain('孤儿仓库');

    // 5. 触发在途扫描后卸载组件，Promise 晚到不得触发未捕获异常
    act(() => {
      findButton('重新扫描').click();
    });
    act(() => {
      root.unmount();
    });
    await act(async () => {
      resolveLateUsage(sampleUsage);
      await Promise.resolve();
    });
    // 重新建一个空 root 供 afterEach 正常 unmount
    root = createRoot(container);
  });

  it('Escape 三层仲裁：前景模态(50) > 内联删除确认(25) > SettingsView shellView(20)，绝不劫持前景弹窗也不误关设置页', async () => {
    const onSettingsClose = vi.fn();
    const onModalClose = vi.fn();
    let modalOpen = false;
    let rerenderHost!: () => void;
    function ShellHost(): JSX.Element {
      useLayerEscape(true, onSettingsClose, { scope: 'window', priority: ESCAPE_PRIORITY.shellView });
      useLayerEscape(modalOpen, onModalClose, { scope: 'window', priority: 50 });
      return <StorageUsageCard />;
    }
    rerenderHost = () => {
      act(() => {
        root.render(<ShellHost />);
      });
    };
    window.cyberslots = {
      storageUsageGet: vi.fn(async () => sampleUsage),
      storageShadowRepos: vi.fn(async () => sampleRepos),
      storageShadowDestroyRepo: vi.fn(async () => ({ freedBytes: 0 })),
      storageShadowClean: vi.fn(async () => ({ removedRepos: 0, removedTmpPacks: 0, freedBytes: 0 })),
      storageShadowGc: vi.fn(async () => ({ repos: 0, beforeBytes: 0, afterBytes: 0 })),
      storageShadowPruneArchived: vi.fn(async () => ({ repos: 0, beforeBytes: 0, afterBytes: 0 })),
    } as never;

    rerenderHost();
    await flush();

    act(() => {
      findButton('按仓管理').click();
    });
    await flush();
    act(() => {
      [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '清除')[0]!.click();
    });
    expect(findButton('确认清除')).toBeTruthy();

    // 场景 A：叠加前景模态(priority=50)时，首次 Esc 必须先关前景模态，不得被后台内联确认态劫持
    modalOpen = true;
    rerenderHost();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onModalClose).toHaveBeenCalledTimes(1);
    expect(onSettingsClose).not.toHaveBeenCalled();
    expect(findButton('确认清除')).toBeTruthy();

    // 关闭前景模态后，再按 Esc：取消删除确认，绝不关闭宿主 shellView
    modalOpen = false;
    rerenderHost();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onSettingsClose).not.toHaveBeenCalled();
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.trim() === '确认清除')).toBe(false);

    // 再次按 Esc：确认态已消失，此时由宿主 shellView 接管关闭
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onSettingsClose).toHaveBeenCalledTimes(1);
  });

  it('孤儿仓未溢出标题悬停仍可展示完整 40 位哈希；重扫失败清幽灵确认态后首次 Esc 直接关闭宿主 shellView', async () => {
    const onSettingsClose = vi.fn();
    function ShellHost(): JSX.Element {
      useLayerEscape(true, onSettingsClose, { scope: 'window', priority: ESCAPE_PRIORITY.shellView });
      return <StorageUsageCard />;
    }
    const storageShadowRepos = vi
      .fn<() => Promise<ShadowRepoInfo[]>>()
      .mockResolvedValueOnce(sampleRepos)
      .mockRejectedValueOnce(new Error("Error invoking remote method 'storage:shadow-repos': catalog unreadable"));
    window.cyberslots = {
      storageUsageGet: vi.fn(async () => sampleUsage),
      storageShadowRepos,
      storageShadowDestroyRepo: vi.fn(async () => ({ freedBytes: 0 })),
      storageShadowClean: vi.fn(async () => ({ removedRepos: 0, removedTmpPacks: 0, freedBytes: 0 })),
      storageShadowGc: vi.fn(async () => ({ repos: 0, beforeBytes: 0, afterBytes: 0 })),
      storageShadowPruneArchived: vi.fn(async () => ({ repos: 0, beforeBytes: 0, afterBytes: 0 })),
    } as never;

    act(() => {
      root.render(<ShellHost />);
    });
    await flush();

    act(() => {
      findButton('按仓管理').click();
    });
    await flush();

    // 1. P2-1：孤儿仓仅渲染 12 位短哈希（不触发 DOM 溢出），悬停标题仍须弹出完整 40 位哈希 tooltip
    vi.useFakeTimers();
    try {
      const orphanTitleEl = [...container.querySelectorAll('div')].find((d) => d.textContent === 'b'.repeat(12));
      expect(orphanTitleEl).toBeTruthy();
      act(() => {
        orphanTitleEl!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(500);
      });
      expect(document.body.textContent).toContain('b'.repeat(40));
    } finally {
      vi.useRealTimers();
    }

    // 2. P2-2：进入二次确认后点击「重新扫描」且 storageShadowRepos 失败 → 必须清除幽灵确认态，首次按 Esc 直接关闭宿主 shellView
    act(() => {
      [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '清除')[0]!.click();
    });
    expect(findButton('确认清除')).toBeTruthy();

    act(() => {
      findButton('重新扫描').click();
    });
    await flush();
    expect(container.textContent).toContain('catalog unreadable');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onSettingsClose).toHaveBeenCalledTimes(1);
  });
});
