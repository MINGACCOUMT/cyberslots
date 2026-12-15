// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import type {
  WebBookmarkCreateInput,
  WebBookmarkFolderCreateInput,
  WebBookmarkSnapshot,
  WebBookmarkUpdateInput,
  WebViewState,
} from '@shared/webBrowser';
import { translate } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useToastStore } from '../../store/toastStore';
import { resetUiPreferenceStoreForTest, writeUiPreference } from '../../store/uiPreferenceStore';
import WebBrowserPanel from '../WebBrowserPanel';

const resizeCallbacks: Array<() => void> = [];
class FakeResizeObserver {
  constructor(cb?: () => void) {
    if (cb) resizeCallbacks.push(cb);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const SID = 's-bm';

const meta: SessionMeta = {
  id: SID,
  engine: 'kimi',
  title: '书签测试',
  cwd: '/proj',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
};

function makeView(overrides: Partial<WebViewState> = {}): WebViewState {
  return {
    sessionId: SID,
    status: 'ready',
    url: 'https://react.dev/',
    title: 'React',
    canBack: false,
    canForward: false,
    annotating: false,
    recording: { active: false, paused: false, stepCount: 0 },
    consoleErrorCount: 0,
    netErrorCount: 0,
    downloadActive: 0,
    downloadUnread: 0,
    downloadFailed: 0,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    visible: true,
    popped: false,
    ownership: 'external',
    annotateSupported: true,
    tabs: [
      { id: 't1', title: 'React', url: 'https://react.dev/', frozen: false, keepAlive: true, owner: 'user', sessionId: SID },
    ],
    activeTabId: 't1',
    tabLimit: 8,
    devtoolsOpen: false,
    devtoolsMode: 'detach',
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, next: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, next);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const roots: Root[] = [];
let mockSnapshot: WebBookmarkSnapshot;
let changeListener: ((snap: WebBookmarkSnapshot) => void) | null = null;
const mockNavigate = vi.fn(async () => ({ ok: true }));
const mockTabNew = vi.fn(async () => ({ ok: true }));
const mockSetBarVisible = vi.fn(async (visible: boolean) => {
  mockSnapshot = { ...mockSnapshot, showBar: visible, showBarExplicit: true };
  return mockSnapshot;
});
const mockCreateBookmark = vi.fn(async (input: WebBookmarkCreateInput) => {
  const id = `bm-${mockSnapshot.entries.length + 1}`;
  mockSnapshot = {
    ...mockSnapshot,
    entries: [
      ...mockSnapshot.entries,
      {
        id,
        url: input.url,
        title: input.title ?? input.url,
        source: 'user',
        parentId: input.parentId ?? 'bar',
        order: mockSnapshot.entries.length,
        createdAt: Date.now(),
      },
    ],
  };
  return { ok: true, snapshot: mockSnapshot, createdId: id };
});
const mockUpdateBookmark = vi.fn(async (input: WebBookmarkUpdateInput) => {
  mockSnapshot = {
    ...mockSnapshot,
    entries: mockSnapshot.entries.map((e) =>
      e.id === input.id
        ? {
            ...e,
            title: input.title ?? e.title,
            url: input.url ?? e.url,
            parentId: input.parentId ?? e.parentId,
          }
        : e,
    ),
  };
  return { ok: true, snapshot: mockSnapshot };
});
const mockDeleteBookmark = vi.fn(async (id: string) => {
  mockSnapshot = {
    ...mockSnapshot,
    entries: mockSnapshot.entries.filter((e) => e.id !== id),
  };
  return { ok: true, snapshot: mockSnapshot };
});
const mockCreateFolder = vi.fn(async (input: WebBookmarkFolderCreateInput) => {
  const id = `fld-${mockSnapshot.folders.length + 1}`;
  mockSnapshot = {
    ...mockSnapshot,
    folders: [
      ...mockSnapshot.folders,
      {
        id,
        parentId: input.parentId ?? 'bar',
        title: input.title,
        order: mockSnapshot.folders.length,
        createdAt: Date.now(),
      },
    ],
  };
  return { ok: true, snapshot: mockSnapshot, createdId: id };
});
const mockDeleteFolder = vi.fn(async (id: string) => {
  mockSnapshot = {
    ...mockSnapshot,
    folders: mockSnapshot.folders.filter((f) => f.id !== id),
    entries: mockSnapshot.entries.filter((e) => e.parentId !== id),
  };
  return { ok: true, snapshot: mockSnapshot };
});
const mockImportHtml = vi.fn(async () => ({ ok: true, added: 2, snapshot: mockSnapshot }));
const mockExportHtml = vi.fn(async () => ({ ok: true, count: mockSnapshot.entries.length }));
const mockOpenAll = vi.fn(async () => ({ opened: 1, total: 1 }));

async function mountPanel(viewOverrides: Partial<WebViewState> = {}): Promise<HTMLElement> {
  await act(async () => {
    useChatStore.setState({
      settings: { language: 'zh', browser: { tabLimit: 8 } } as unknown as AppSettings,
      webViews: { [SID]: makeView(viewOverrides) },
      rightPanels: { [SID]: { open: true, activeTab: 'web' } },
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<WebBrowserPanel sessionId={SID} meta={meta} width={480} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

beforeEach(() => {
  resizeCallbacks.length = 0;
  resetUiPreferenceStoreForTest();
  useToastStore.getState().dismiss();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  changeListener = null;
  mockSnapshot = {
    showBar: true,
    showBarExplicit: true,
    lastFolderId: 'bar',
    folders: [
      { id: 'f-docs', parentId: 'bar', title: 'Docs', order: 0, createdAt: 10 },
    ],
    entries: [
      { id: 'b-vite', url: 'https://vite.dev/', title: 'Vite', source: 'user', parentId: 'bar', order: 1, createdAt: 11 },
      { id: 'b-sub', url: 'https://vitest.dev/', title: 'Vitest', source: 'user', parentId: 'f-docs', order: 0, createdAt: 12 },
      { id: 'b-other', url: 'https://typescriptlang.org/', title: 'TS', source: 'user', parentId: 'other', order: 0, createdAt: 13 },
    ],
  };

  window.cyberslots = {
    ...window.cyberslots,
    webNavigate: mockNavigate,
    webTabNew: mockTabNew,
    webRecordSnapshot: vi.fn(async () => ({ sessionId: SID, tabId: 't1', steps: [], active: false, paused: false, startedAt: 0 })),
    webChromeHistory: vi.fn(async () => []),
    webBookmarkList: vi.fn(async () => mockSnapshot.entries),
    webBookmarkSnapshot: vi.fn(async () => mockSnapshot),
    webBookmarkCreate: mockCreateBookmark,
    webBookmarkUpdate: mockUpdateBookmark,
    webBookmarkDelete: mockDeleteBookmark,
    webBookmarkFolderCreate: mockCreateFolder,
    webBookmarkFolderUpdate: vi.fn(async () => ({ ok: true, snapshot: mockSnapshot })),
    webBookmarkFolderDelete: mockDeleteFolder,
    webBookmarkMove: vi.fn(async () => ({ ok: true, snapshot: mockSnapshot })),
    webBookmarkSetBarVisible: mockSetBarVisible,
    webBookmarkOpenAll: mockOpenAll,
    webBookmarkImportHtml: mockImportHtml,
    webBookmarkExportHtml: mockExportHtml,
    onWebBookmarksChanged: vi.fn((cb: (s: WebBookmarkSnapshot) => void) => {
      changeListener = cb;
      return () => {
        changeListener = null;
      };
    }),
    webUrlPool: vi.fn(async () => []),
    webDebugWatch: vi.fn(async () => undefined),
    webSetBounds: vi.fn(async () => undefined),
  } as unknown as typeof window.cyberslots;
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  useChatStore.setState({ webViews: {}, rightPanels: {} });
});

describe('BookmarkUI · 桌面端书签管理闭环', () => {
  it('点地址栏星标加入书签并弹窗，支持修改标题/网址后保存与删除', async () => {
    const host = await mountPanel({ url: 'https://react.dev/', title: 'React' });
    const starBtn = host.querySelector<HTMLButtonElement>('[data-bookmark-star]')!;
    expect(starBtn).toBeTruthy();

    // 首次点击未收藏页面：立刻创建并打开「已添加书签」弹窗
    await act(async () => {
      starBtn.click();
    });
    expect(mockCreateBookmark).toHaveBeenCalledWith({
      url: 'https://react.dev/',
      title: 'React',
      parentId: 'bar',
    });
    expect(document.body.textContent).toContain(translate('webBookmarkAddDialogTitle'));

    // 修改名称与 URL 并点完成
    const inputs = [...document.querySelectorAll<HTMLInputElement>('form input[type="text"]')];
    expect(inputs.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      setInputValue(inputs[0]!, 'React Docs');
      setInputValue(inputs[1]!, 'https://react.dev/learn');
    });
    const doneBtn = [...document.querySelectorAll('form button[type="submit"]')][0] as HTMLButtonElement;
    await act(async () => {
      doneBtn.click();
    });
    expect(mockUpdateBookmark).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'React Docs',
        url: 'https://react.dev/learn',
        parentId: 'bar',
      }),
    );
    expect(host.textContent).toContain('React Docs');

    // 右键书签栏既有书签 → 点「编辑…」打开「修改书签」并点删除
    const bmBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Vite')!;
    expect(bmBtn).toBeTruthy();
    await act(async () => {
      bmBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
    });
    const editAction = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('webBookmarkEditAction'),
    )!;
    expect(editAction).toBeTruthy();
    await act(async () => {
      editAction.click();
    });
    expect(document.body.textContent).toContain(translate('webBookmarkEditDialogTitle'));
    const delBtn = [...document.querySelectorAll('form button')].find(
      (b) => b.textContent?.trim() === translate('webBookmarkDelete'),
    ) as HTMLButtonElement;
    await act(async () => {
      delBtn.click();
    });
    expect(mockDeleteBookmark).toHaveBeenCalledWith('b-vite');
  });

  it('点击书签栏文件夹与「其他书签」展开子项，中键点击触发全部打开', async () => {
    const host = await mountPanel();
    const docsBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Docs')!;
    expect(docsBtn).toBeTruthy();

    await act(async () => {
      docsBtn.click();
    });
    expect(document.body.textContent).toContain('Vitest');

    await act(async () => {
      docsBtn.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(mockOpenAll).toHaveBeenCalledWith(SID, 'f-docs');

    const otherBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('webBookmarksOtherRoot'),
    )!;
    expect(otherBtn).toBeTruthy();
    await act(async () => {
      otherBtn.click();
    });
    expect(document.body.textContent).toContain('TS');
  });

  it('书签管理器支持搜索、导入导出 HTML、文件夹带确认删除以及接收远端变更广播', async () => {
    const host = await mountPanel();
    const moreBtn = [...host.querySelectorAll('button')].find((b) =>
      b.querySelector('.lucide-ellipsis, .lucide-more-horizontal'),
    )!;
    await act(async () => {
      moreBtn.click();
    });
    const mgrMenuBtn = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('webBookmarkManagerMenu'),
    )!;
    await act(async () => {
      mgrMenuBtn.click();
    });
    expect(document.body.textContent).toContain(translate('webBookmarkManagerTitle'));

    // 搜索筛选
    const searchInput = document.querySelector<HTMLInputElement>(
      `input[placeholder="${translate('webBookmarkSearchPlaceholder')}"]`,
    )!;
    await act(async () => {
      setInputValue(searchInput, 'TS');
    });
    expect(document.body.textContent).toContain(translate('webBookmarkSearchResults'));
    expect(document.body.textContent).toContain('https://typescriptlang.org/');

    // 导入 / 导出 HTML
    const importBtn = document.querySelector<HTMLButtonElement>(`button[aria-label="${translate('webBookmarkImportHtml')}"]`)!;
    const exportBtn = document.querySelector<HTMLButtonElement>(`button[aria-label="${translate('webBookmarkExportHtml')}"]`)!;
    await act(async () => {
      importBtn.click();
      exportBtn.click();
    });
    expect(mockImportHtml).toHaveBeenCalledTimes(1);
    expect(mockExportHtml).toHaveBeenCalledTimes(1);

    // 清空搜索并在左树点击删除 Docs 文件夹 → 出现非空删除确认框 → 确认后删除
    await act(async () => {
      setInputValue(searchInput, '');
    });
    const treeDelBtns = document.querySelectorAll<HTMLButtonElement>(`aside button[aria-label="${translate('webBookmarkDelete')}"]`);
    expect(treeDelBtns.length).toBeGreaterThan(0);
    await act(async () => {
      treeDelBtns[0]!.click();
    });
    expect(document.body.textContent).toContain(translate('webBookmarkDeleteFolderConfirmTitle'));
    const confirmDelBtn = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('webBookmarkDeleteFolderBtn'),
    )!;
    await act(async () => {
      confirmDelBtn.click();
    });
    expect(mockDeleteFolder).toHaveBeenCalledWith('f-docs');

    // 远端广播关闭书签栏时即时隐藏书签条
    await act(async () => {
      changeListener?.({ ...mockSnapshot, showBar: false });
    });
    expect(host.textContent).not.toContain('Vite');
  });

  it('已收藏页星标语义为编辑，Cmd+Shift+B 在面板内拦截生效，ResizeObserver 缩窄显现溢出 »，导入超限显式报错', async () => {
    const host = await mountPanel({ url: 'https://vite.dev/', title: 'Vite' });
    const starBtn = host.querySelector<HTMLButtonElement>('[data-bookmark-star]')!;
    expect(starBtn.getAttribute('aria-label')).toBe(translate('webBookmarkEditCurrent'));

    // Cmd+Shift+B（macOS 语义）阻止冒泡并切换书签栏显隐
    const aside = host.querySelector('aside')!;
    const evt = new KeyboardEvent('keydown', { key: 'b', metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
    const stopSpy = vi.spyOn(evt, 'stopPropagation');
    await act(async () => {
      aside.dispatchEvent(evt);
    });
    expect(stopSpy).toHaveBeenCalled();
    expect(mockSetBarVisible).toHaveBeenCalledWith(false);
    await act(async () => {
      aside.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(mockSetBarVisible).toHaveBeenCalledWith(true);

    // 模拟真实宽度缩窄：ResizeObserver 触发后尾部书签折叠进 » 溢出按钮
    const wrap = host.querySelector('.bm-items, div.overflow-hidden') as HTMLDivElement;
    expect(wrap).toBeTruthy();
    Object.defineProperty(wrap, 'clientWidth', { configurable: true, value: 80 });
    for (const btn of wrap.querySelectorAll('button')) {
      btn.getBoundingClientRect = () => ({ left: 0, top: 0, right: 90, bottom: 20, width: 90, height: 20, x: 0, y: 0, toJSON: () => ({}) });
    }
    await act(async () => {
      for (const cb of resizeCallbacks) cb();
    });
    const overflowBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${translate('webBookmarkOverflowMore')}"]`);
    expect(overflowBtn).toBeTruthy();

    // 导入超限错误不再误报“未发现新书签”
    mockImportHtml.mockResolvedValueOnce({ ok: false, error: 'file-too-large', added: 0, snapshot: mockSnapshot } as never);
    const moreBtn = [...host.querySelectorAll('button')].find((b) =>
      b.querySelector('.lucide-ellipsis, .lucide-more-horizontal'),
    )!;
    await act(async () => {
      moreBtn.click();
    });
    const mgrMenuBtn = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('webBookmarkManagerMenu'),
    )!;
    await act(async () => {
      mgrMenuBtn.click();
    });
    const importBtn = document.querySelector<HTMLButtonElement>(`button[aria-label="${translate('webBookmarkImportHtml')}"]`)!;
    await act(async () => {
      importBtn.click();
    });
    expect(document.body.textContent).toContain(translate('webBookmarkImportHtmlTooLarge'));
  });

  it('空栏变为非空时动态挂载 ResizeObserver 并溢出，星标竞态可被管理器打断，导出/切栏/上限错误正确反馈', async () => {
    mockSnapshot = {
      showBar: true,
      showBarExplicit: true,
      lastFolderId: 'bar',
      folders: [],
      entries: [],
    };
    const host = await mountPanel({ url: 'https://new-site.example/', title: 'NewSite' });
    const observersBefore = resizeCallbacks.length;
    expect(host.querySelector('.bm-items, div.overflow-hidden')).toBeNull();

    // 远端推送第一条书签：书签条从空切为非空后，ResizeObserver 自动附着并在缩窄时显示 »
    await act(async () => {
      changeListener?.({
        ...mockSnapshot,
        entries: [{ id: 'b-1', url: 'https://vite.dev/', title: 'Vite', source: 'user', parentId: 'bar', order: 0, createdAt: 1 }],
      });
    });
    expect(resizeCallbacks.length).toBeGreaterThan(observersBefore);
    const wrap = host.querySelector('.bm-items, div.overflow-hidden') as HTMLDivElement;
    expect(wrap).toBeTruthy();
    Object.defineProperty(wrap, 'clientWidth', { configurable: true, value: 80 });
    for (const btn of wrap.querySelectorAll('button')) {
      btn.getBoundingClientRect = () => ({ left: 0, top: 0, right: 90, bottom: 20, width: 90, height: 20, x: 0, y: 0, toJSON: () => ({}) });
    }
    await act(async () => {
      for (const cb of resizeCallbacks) cb();
    });
    expect(host.querySelector(`button[aria-label="${translate('webBookmarkOverflowMore')}"]`)).toBeTruthy();

    // 星标异步创建期间打开管理器：星标返回后不得打断并覆盖管理器弹窗
    let resolveCreate: ((v: { ok: boolean; snapshot: WebBookmarkSnapshot; createdId: string }) => void) | null = null;
    mockCreateBookmark.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const starBtn = host.querySelector<HTMLButtonElement>('[data-bookmark-star]')!;
    await act(async () => {
      starBtn.click();
    });
    const moreBtn = [...host.querySelectorAll('button')].find((b) =>
      b.querySelector('.lucide-ellipsis, .lucide-more-horizontal'),
    )!;
    await act(async () => {
      moreBtn.click();
    });
    const mgrMenuBtn = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('webBookmarkManagerMenu'),
    )!;
    await act(async () => {
      mgrMenuBtn.click();
    });
    expect(document.body.textContent).toContain(translate('webBookmarkManagerTitle'));

    await act(async () => {
      resolveCreate?.({
        ok: true,
        snapshot: {
          ...mockSnapshot,
          entries: [
            { id: 'b-new', url: 'https://new-site.example/', title: 'NewSite', source: 'user', parentId: 'bar', order: 1, createdAt: 2 },
          ],
        },
        createdId: 'b-new',
      });
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain(translate('webBookmarkManagerTitle'));
    expect(document.body.textContent).not.toContain(translate('webBookmarkAddDialogTitle'));

    // 管理器内导出 HTML 返回 locked 显式报错
    mockExportHtml.mockResolvedValueOnce({ ok: false, error: 'locked' } as never);
    const exportBtn = document.querySelector<HTMLButtonElement>(`button[aria-label="${translate('webBookmarkExportHtml')}"]`)!;
    await act(async () => {
      exportBtn.click();
    });
    expect(document.body.textContent).toContain(translate('webBookmarkErrLocked'));

    // 星标超限与只读锁切栏均显式提示且不改坏状态
    mockCreateBookmark.mockResolvedValueOnce({ ok: false, error: 'cap-reached', snapshot: mockSnapshot } as never);
    const host2 = await mountPanel({ url: 'https://cap.example/', title: 'Cap' });
    await act(async () => {
      host2.querySelector<HTMLButtonElement>('[data-bookmark-star]')!.click();
    });
    expect(useToastStore.getState().active?.message).toBe(translate('webBookmarkErrCapReached'));

    mockSetBarVisible.mockResolvedValueOnce({ ...mockSnapshot, showBar: true, error: 'locked' });
    const aside = host2.querySelector('aside')!;
    await act(async () => {
      aside.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(useToastStore.getState().active?.message).toBe(translate('webBookmarkErrLocked'));
    expect(host2.querySelector('aside')?.textContent).toContain(translate('webBookmarkEmpty'));

    // 管理器内直接删除书签返回 locked 时显示状态报错
    const moreBtn2 = [...host2.querySelectorAll('button')].find((b) =>
      b.querySelector('.lucide-ellipsis, .lucide-more-horizontal'),
    )!;
    mockSnapshot = {
      ...mockSnapshot,
      entries: [{ id: 'b-keep', url: 'https://keep.example/', title: 'Keep', source: 'user', parentId: 'bar', order: 0, createdAt: 1 }],
    };
    await act(async () => {
      changeListener?.(mockSnapshot);
    });
    await act(async () => {
      moreBtn2.click();
    });
    const mgrMenu2 = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('webBookmarkManagerMenu'),
    )!;
    await act(async () => {
      mgrMenu2.click();
    });
    mockDeleteBookmark.mockResolvedValueOnce({ ok: false, error: 'locked', snapshot: mockSnapshot } as never);
    const delBtnInMgr = document.querySelector<HTMLButtonElement>(`section button[aria-label="${translate('webBookmarkDelete')}"]`)!;
    await act(async () => {
      delBtnInMgr.click();
    });
    expect(document.body.textContent).toContain(translate('webBookmarkErrLocked'));
  });

  it('首次加载遇到 showBarExplicit=false 且 locked=true 时不发 setter 写盘并提示只读锁，二次挂载不重复提示', async () => {
    resetUiPreferenceStoreForTest();
    writeUiPreference('webShowBookmarks', false);
    const lockedInitial: WebBookmarkSnapshot = {
      showBar: true,
      showBarExplicit: false,
      locked: true,
      lastFolderId: 'bar',
      folders: [],
      entries: [],
    };
    window.cyberslots = {
      ...window.cyberslots,
      webBookmarkSnapshot: vi.fn(async () => lockedInitial),
    } as unknown as typeof window.cyberslots;

    await mountPanel({ url: 'https://react.dev/', title: 'React' });
    expect(mockSetBarVisible).not.toHaveBeenCalled();
    expect(useToastStore.getState().active?.message).toBe(translate('webBookmarkErrLocked'));

    useToastStore.getState().dismiss();
    await mountPanel({ url: 'https://react.dev/', title: 'React' });
    expect(mockSetBarVisible).not.toHaveBeenCalled();
    expect(useToastStore.getState().active).toBeNull();
  });
});
