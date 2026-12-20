// @vitest-environment jsdom
/**
 * airspace 迁移契约测试（Phase 2）：
 * - 五个漏网浮层 + 全局确认层都经 OverlaySurface/useAirspaceLayer 自动登记；
 * - 密码气泡：停靠态（dock）与 global 弹出态均不再登记 web.passwordAsk 隐藏网页；
 * - view 级组件（设置/用量/定时/归档）在源码层保留 useAirspaceLayer('view')；
 * - 工作流/赛马/文件夹选择/赛马发令等以源码形状锚定迁移结果。
 *
 * 原生 WebContentsView 的层叠无法在 jsdom 证明；这里证明的是「登记契约」与
 * 「不再回退成逐信号接线」。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebPermissionAsk } from '@shared/webBrowser';
import { useAirspaceStore } from '../store/airspaceStore';
import { useWebAcceptStore } from '../store/webAcceptStore';
import { useWebExternalAnnotateStore } from '../store/webExternalAnnotateStore';
import { useWebPasswordStore } from '../store/webPasswordStore';
import { useWebPermissionStore } from '../store/webPermissionStore';
import { useWebSendGateStore } from '../store/webSendGateStore';
import WebPermissionDialog from './WebPermissionDialog';
import WebSendConfirmDialog from './WebSendConfirmDialog';
import WebAcceptCompareDialog from './WebAcceptCompareDialog';
import WebExternalAnnotateDialog from './WebExternalAnnotateDialog';
import SelectionViewerModal from './SelectionViewerModal';
import WorkspaceDialog from './WorkspaceDialog';
import WebPasswordSaveDialog, { shouldShowGlobalPasswordPrompt } from './WebPasswordSaveDialog';
import { PASSWORD_SAVE_PROTECT_MS } from './WebPasswordSaveCard';
import { translate } from '../i18n';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
}

function reasons(): { kind: string; source: string }[] {
  return [...useAirspaceStore.getState().reasons.values()].map((r) => ({ kind: r.kind, source: r.source }));
}

function src(file: string): string {
  return readFileSync(join(process.cwd(), 'src/renderer/src/components', file), 'utf8');
}

const ASK: WebPermissionAsk = {
  requestId: 'perm-1',
  sessionId: 's1',
  origin: 'https://example.test',
  permission: 'geolocation',
};

beforeEach(() => {
  act(() => {
    useAirspaceStore.getState().clear();
    useWebPermissionStore.setState({ pending: null });
    useWebSendGateStore.setState({ pending: null });
    useWebAcceptStore.setState({ compare: null });
    useWebExternalAnnotateStore.setState({ phase: null });
    useWebPasswordStore.setState({ pending: null });
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  act(() => useAirspaceStore.getState().clear());
});

describe('全局浮层自动登记', () => {
  it('WebPermissionDialog：pending → overlay reason，关闭后释放', async () => {
    await mount(<WebPermissionDialog />);
    expect(reasons()).toEqual([]);
    await act(async () => {
      useWebPermissionStore.setState({ pending: ASK });
    });
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.permission' }]);
    await act(async () => {
      useWebPermissionStore.setState({ pending: null });
    });
    // 离场动画期间 reason 必须保活（surface 仍挂载），动画结束后才释放。
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.permission' }]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(reasons()).toEqual([]);
  });

  it('WebSendConfirmDialog：pending → web.sendGate', async () => {
    await mount(<WebSendConfirmDialog />);
    await act(async () => {
      useWebSendGateStore.setState({
        pending: {
          kind: 'annotations',
          n: 1,
          n2: 0,
          url: 'https://example.test',
          ownership: 'external',
          hits: [],
          resolve: () => undefined,
        },
      });
    });
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.sendGate' }]);
  });

  it('WebAcceptCompareDialog：compare → web.acceptCompare', async () => {
    await mount(<WebAcceptCompareDialog />);
    await act(async () => {
      useWebAcceptStore.setState({
        compare: { sessionId: 's1', batchId: 'b1', itemId: 'i1', phase: 'loading' },
      });
    });
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.acceptCompare' }]);
  });

  it('WebExternalAnnotateDialog：phase → web.extAnnotate', async () => {
    await mount(<WebExternalAnnotateDialog />);
    await act(async () => {
      useWebExternalAnnotateStore.setState({ phase: 'pick', sessionId: 's1' });
    });
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'web.extAnnotate' }]);
  });

  it('WebPasswordSaveDialog：dock 停靠态走零白屏让位且与 global 弹出态均不登记 airspace', async () => {
    await mount(<WebPasswordSaveDialog sessionId="s-dock" />);
    await act(async () => {
      useWebPasswordStore.setState({
        pending: { requestId: 'p1', sessionId: 's-dock', origin: 'https://a.test', username: 'u' },
      });
    });
    expect(reasons()).toEqual([]);
    const dockEl = document.querySelector('[data-web-password-dock]');
    expect(dockEl).not.toBeNull();
    expect(dockEl?.querySelector('.w-full')).not.toBeNull();

    // 卸载面板内实例，换 global 挂载同样不登记 airspace。
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    act(() => useAirspaceStore.getState().clear());
    await mount(<WebPasswordSaveDialog anchor="global" />);
    expect(reasons()).toEqual([]);
  });

  it('WebPasswordSaveDialog：dock 仅焦点在卡内时响应 Esc 且带 500ms 防误点；global 避让右栏、点外部只收起成钥匙图标不取消', async () => {
    const answerSpy = vi.fn(async () => ({ ok: true as const }));
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      ...(window.cyberslots ?? {}),
      webPasswordSaveAnswer: answerSpy,
    };
    const askDock = { requestId: 'p-dock', sessionId: 's-dock', origin: 'https://a.test', username: 'alice' };
    vi.useFakeTimers();
    try {
      await mount(<WebPasswordSaveDialog sessionId="s-dock" />);
      await act(async () => {
        useWebPasswordStore.setState({ pending: askDock });
      });

      const dockEl = document.querySelector<HTMLElement>('[data-web-password-dock]')!;
      // 用户名带显式前缀标签且与截断值分离，防网页注入长文案冒充说明
      expect(dockEl.textContent).toContain(translate('webPwSaveUserLabel'));
      expect(dockEl.querySelector('[data-web-pw-username]')?.textContent).toBe('alice');

      // 500ms 防误点保护窗内点击「保存」/「永不」均被免疫
      const saveBtnEarly = [...dockEl.querySelectorAll('button')].find((b) => b.textContent?.trim() === translate('webPwSave'))!;
      await act(async () => {
        saveBtnEarly.click();
      });
      expect(answerSpy).not.toHaveBeenCalled();
      expect(useWebPasswordStore.getState().pending).toEqual(askDock);

      // 超过 500ms 后点击有效（这里先测 Esc 与 overlay 隔离，再测按钮）
      await act(async () => {
        vi.advanceTimersByTime(PASSWORD_SAVE_PROTECT_MS + 20);
      });

      // 1. dock 态：上方有其他 overlay 时加 inert 并屏蔽 Esc；焦点在卡外（如聊天输入框）时按 Esc 也不误取消
      let release!: () => void;
      await act(async () => {
        release = useAirspaceStore.getState().register({ kind: 'overlay', source: 'web.permission' });
      });
      try {
        expect(dockEl.hasAttribute('inert')).toBe(true);
        await act(async () => {
          document.body.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
        expect(useWebPasswordStore.getState().pending).toEqual(askDock);
        expect(answerSpy).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          release();
        });
      }
      expect(dockEl.hasAttribute('inert')).toBe(false);
      await act(async () => {
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(useWebPasswordStore.getState().pending).toEqual(askDock);
      expect(answerSpy).not.toHaveBeenCalled();

      // 焦点移入停靠卡内，Esc 正常取消
      await act(async () => {
        saveBtnEarly.focus();
      });
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(useWebPasswordStore.getState().pending).toBeNull();
      expect(answerSpy).toHaveBeenCalledWith('p-dock', 'cancel');

      // 2. global 弹出态：右侧存在另一个会话的网页 dock 时主动左移避让且不登记 airspace
      for (const root of roots.splice(0)) {
        await act(async () => {
          root.unmount();
        });
      }
      answerSpy.mockClear();
      const fakeDock = document.createElement('div');
      fakeDock.setAttribute('data-web-dock-placeholder', '');
      fakeDock.getBoundingClientRect = () =>
        ({ left: 600, top: 80, right: 1020, bottom: 700, width: 420, height: 620, x: 600, y: 80, toJSON: () => ({}) }) as DOMRect;
      document.body.appendChild(fakeDock);

      const askGlobal = { requestId: 'p-mask', sessionId: 's-other', origin: 'https://a.test', username: 'alice' };
      await mount(<WebPasswordSaveDialog anchor="global" />);
      await act(async () => {
        useWebPasswordStore.setState({ pending: askGlobal });
      });
      const globalCard = document.querySelector<HTMLElement>('div.fixed.top-14')!;
      expect(globalCard).not.toBeNull();
      // 右偏移 >= window.innerWidth - (600 + DOCK_LEFT_INSET 4) + 12，避开 B 会话右栏网页且 0 airspace 隐藏
      const rightPx = Number.parseInt(globalCard.style.right, 10);
      expect(rightPx).toBeGreaterThanOrEqual(window.innerWidth - 604 + 12);
      expect(reasons()).toEqual([]);

      // 上方有其他 overlay 时外部 pointerdown 不收起也不取消；overlay 关闭后外部点击仅收起成钥匙图标（绝不取消请求！）
      await act(async () => {
        release = useAirspaceStore.getState().register({ kind: 'overlay', source: 'web.permission' });
      });
      try {
        await act(async () => {
          document.body.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
        expect(useWebPasswordStore.getState().pending).toEqual(askGlobal);
        expect(document.querySelector('[data-web-password-collapsed]')).toBeNull();
        expect(answerSpy).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          release();
        });
      }

      await act(async () => {
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      });
      // 收起为小钥匙图标，pending 完整保留、answerSpy 未被调用 cancel
      expect(useWebPasswordStore.getState().pending).toEqual(askGlobal);
      expect(answerSpy).not.toHaveBeenCalled();
      const collapsedPill = document.querySelector<HTMLElement>('[data-web-password-collapsed]');
      expect(collapsedPill).not.toBeNull();
      // 收起态不抢 Esc
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(useWebPasswordStore.getState().pending).toEqual(askGlobal);

      // 点小钥匙图标重新展开并重新武装 500ms 防误点保护
      await act(async () => {
        collapsedPill!.querySelector('button')!.click();
      });
      expect(document.querySelector('[data-web-password-collapsed]')).toBeNull();
      const saveGlobalEarly = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === translate('webPwSave'))!;
      await act(async () => {
        saveGlobalEarly.click();
      });
      expect(answerSpy).not.toHaveBeenCalled();
      await act(async () => {
        vi.advanceTimersByTime(PASSWORD_SAVE_PROTECT_MS + 20);
      });
      await act(async () => {
        saveGlobalEarly.click();
      });
      expect(answerSpy).toHaveBeenCalledWith('p-mask', 'save');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shouldShowGlobalPasswordPrompt 在回嵌切会话/全屏叠层/非 web 面板时开启全局兜底且与面板内视口严格互斥', () => {
    const ask = { requestId: 'p-s1', sessionId: 's1', origin: 'https://login.test', username: 'alice' };
    const readyView = { popped: false, status: 'ready' as const };
    const webPanel = { open: true, activeTab: 'web' };

    // 1. 弹出态由 PopupPasswordInterruptSlot 承接，主窗全局兜底不重复渲染
    expect(
      shouldShowGlobalPasswordPrompt({
        pending: ask,
        activeSessionId: 's1',
        activeRaceId: null,
        windowOverlayOpen: false,
        view: { popped: true, status: 'ready' },
        rightPanel: webPanel,
        hasSession: true,
      }),
    ).toBe(false);

    // 2. s1 当前活跃且网页视口可见 -> 由面板内视口承接（全局关闭，互斥）
    expect(
      shouldShowGlobalPasswordPrompt({
        pending: ask,
        activeSessionId: 's1',
        activeRaceId: null,
        windowOverlayOpen: false,
        view: readyView,
        rightPanel: webPanel,
        hasSession: true,
      }),
    ).toBe(false);

    // 3. 回嵌后主窗正停在 s2 / 全屏叠层 / 赛马 / 收起右栏 / 加载错误页 -> 全局兜底立即接管
    expect(
      shouldShowGlobalPasswordPrompt({
        pending: ask,
        activeSessionId: 's2',
        activeRaceId: null,
        windowOverlayOpen: false,
        view: readyView,
        rightPanel: webPanel,
        hasSession: true,
      }),
    ).toBe(true);
    expect(
      shouldShowGlobalPasswordPrompt({
        pending: ask,
        activeSessionId: 's1',
        activeRaceId: null,
        windowOverlayOpen: true,
        view: readyView,
        rightPanel: webPanel,
        hasSession: true,
      }),
    ).toBe(true);
    expect(
      shouldShowGlobalPasswordPrompt({
        pending: ask,
        activeSessionId: 's1',
        activeRaceId: 'race-1',
        windowOverlayOpen: false,
        view: readyView,
        rightPanel: webPanel,
        hasSession: true,
      }),
    ).toBe(true);
    expect(
      shouldShowGlobalPasswordPrompt({
        pending: ask,
        activeSessionId: 's1',
        activeRaceId: null,
        windowOverlayOpen: false,
        view: { popped: false, status: 'error' },
        rightPanel: webPanel,
        hasSession: true,
      }),
    ).toBe(true);
    expect(
      shouldShowGlobalPasswordPrompt({
        pending: ask,
        activeSessionId: 's1',
        activeRaceId: null,
        windowOverlayOpen: false,
        view: readyView,
        rightPanel: { open: false, activeTab: 'web' },
        hasSession: true,
      }),
    ).toBe(true);
  });

  it('SelectionViewerModal：open → window 模式 portal 到 body + reason', async () => {
    await mount(<SelectionViewerModal open onClose={() => undefined} selections={[]} />);
    expect(reasons()).toEqual([{ kind: 'overlay', source: 'selection.viewer' }]);
    const overlay = document.querySelector('body > div.fixed.inset-0') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.className).toContain('modal-backdrop');
    expect(overlay.className).not.toContain('bg-black/');
  });

  it('WorkspaceDialog：无宿主时就地 fixed、不登记；有宿主时列内也不登记', async () => {
    await mount(<WorkspaceDialog open onClose={() => undefined} />);
    // 无 ChatView 即无 dock：column 模式就地渲染 fixed，不登记 airspace reason。
    expect(reasons()).toEqual([]);
    expect(document.querySelector('div.fixed.inset-0')).not.toBeNull();
  });
});

describe('源码形状锚点（迁移不得回退）', () => {
  it('WorkflowRail / FolderBrowserModal / RaceSetup 使用 OverlaySurface window', () => {
    for (const [file, source] of [
      ['WorkflowRail.tsx', 'workflow.rail'],
      ['FolderBrowserModal.tsx', 'folder.browser'],
      ['race/RaceSetup.tsx', 'race.setup'],
    ] as const) {
      const text = src(file);
      expect(text, file).toContain('<OverlaySurface');
      expect(text, file).toContain('mode="window"');
      expect(text, file).toContain(`source="${source}"`);
    }
    // 根级 body portal 已全部移除（FolderBrowserModal 排序菜单亦已迁入 PopoverSurface）。
    expect(src('WorkflowRail.tsx')).not.toContain('createPortal(');
    expect(src('race/RaceSetup.tsx')).not.toContain('createPortal(');
    expect(src('FolderBrowserModal.tsx')).not.toContain('createPortal(');
    expect(src('FolderBrowserModal.tsx')).toContain('source="folder.sortMenu"');
  });

  it('WorkspaceDialog 使用 OverlaySurface column 且遮罩层为纯透明（bg-transparent，契约 289）', () => {
    const text = src('WorkspaceDialog.tsx');
    expect(text).toContain('mode="column"');
    expect(text).toContain('source="workspace.dialog"');
    expect(text).toContain('bg-transparent');
    expect(text).not.toContain('bg-black/');
  });

  it('顶栏通知中心 / 设备负载 / 控制状态浮层使用 PopoverSurface（不再裸 fixed / body portal）', () => {
    for (const [file, source] of [
      ['NotificationCenterButton.tsx', 'source="header.notification"'],
      ['DeviceOverloadBadge.tsx', 'source="header.deviceOverload"'],
      ['ControlStatusBadges.tsx', 'source={`header.control.${desc.kind}`}'],
    ] as const) {
      const text = src(file);
      expect(text, file).toContain('<PopoverSurface');
      expect(text, file).toContain(source);
      expect(text, file).not.toContain('fixed inset-0');
    }
  });

  it('view 级组件登记 view reason（不渲染提示）', () => {
    const expected: [string, string][] = [
      ['SettingsView.tsx', "useAirspaceLayer(mounted && !!settings, 'view', 'view.settings')"],
      ['UsageView.tsx', "useAirspaceLayer(mounted, 'view', 'view.usage')"],
      ['ScheduledView.tsx', 'source="view.scheduled"'],
      ['ArchivedView.tsx', 'source="view.archived"'],
    ];
    for (const [file, needle] of expected) {
      expect(src(file), file).toContain(needle);
    }
    for (const viewModal of ['ScheduledView.tsx', 'ArchivedView.tsx'] as const) {
      const content = src(viewModal);
      expect(content, viewModal).toContain('airspaceKind="view"');
      expect(content, viewModal).not.toContain('useAirspaceLayer(');
    }
  });

  it('WebBrowserPanel 不再消费 sendGate/password/acceptCompare/race/dockMenu 信号', () => {
    const text = src('WebBrowserPanel.tsx');
    for (const dead of [
      'sendGateOpen',
      'passwordAskOpen',
      'acceptCompareOpen',
      'raceOverlay',
      'dockMenusOpen',
      'legacyOverlayOpen',
      'dockMenuCount',
    ]) {
      expect(text, dead).not.toContain(dead);
    }
    expect(text).toContain("useAirspaceLayer(reviewVisible || errorReviewVisible, 'overlay', 'web.review')");
  });
});
