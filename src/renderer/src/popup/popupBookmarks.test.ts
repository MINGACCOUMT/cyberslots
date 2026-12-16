// @vitest-environment jsdom
import { act } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WebBookmarkCreateInput,
  WebBookmarkSnapshot,
  WebBookmarkUpdateInput,
  WebPopupBookmarkAction,
  WebPopupBookmarkMenuRequest,
} from '@shared/webBrowser';
import { initPopupBookmarks, type PopupBookmarksController } from './popupBookmarks';
import { POPUP_BOOKMARKS_I18N, popupBookmarkMessages } from './popupBookmarksI18n';

const SID = 's-pop';
let snap: WebBookmarkSnapshot;
let changedCb: ((s: WebBookmarkSnapshot) => void) | null = null;
let actionCb: ((a: WebPopupBookmarkAction) => void) | null = null;
let ctl: PopupBookmarksController | null = null;

const mockMenu = vi.fn(async (_req: WebPopupBookmarkMenuRequest) => undefined);
const mockOverlay = vi.fn(async () => undefined);
const mockNavigate = vi.fn(async () => ({ ok: true }));
const mockTabNew = vi.fn(async () => ({ ok: true }));
const mockOpenAll = vi.fn(async () => ({ opened: 1, total: 1 }));
const mockImportHtml = vi.fn(async () => ({ ok: true, added: 0, snapshot: snap }));
const mockExportHtml = vi.fn(async () => ({ ok: true, count: 0 }));
const mockSetBarVisible = vi.fn(async (visible: boolean) => {
  snap = { ...snap, showBar: visible, showBarExplicit: true };
  return snap;
});
const mockCreate = vi.fn(async (input: WebBookmarkCreateInput) => {
  const id = `bm-${snap.entries.length + 1}`;
  snap = {
    ...snap,
    entries: [
      ...snap.entries,
      {
        id,
        url: input.url,
        title: input.title ?? input.url,
        source: 'user',
        parentId: input.parentId ?? 'bar',
        order: snap.entries.length,
        createdAt: Date.now(),
      },
    ],
  };
  return { ok: true, snapshot: snap, createdId: id };
});
const mockUpdate = vi.fn(async (input: WebBookmarkUpdateInput) => {
  snap = {
    ...snap,
    entries: snap.entries.map((e) =>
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
  return { ok: true, snapshot: snap };
});
const mockDelete = vi.fn(async (id: string) => {
  snap = { ...snap, entries: snap.entries.filter((e) => e.id !== id) };
  return { ok: true, snapshot: snap };
});

function setupDom(): {
  btnStar: HTMLButtonElement;
  btnMore: HTMLButtonElement;
  barEl: HTMLDivElement;
  overlayEl: HTMLDivElement;
} {
  const btnStar = document.createElement('button');
  btnStar.id = 'btn-bookmark';
  const btnMore = document.createElement('button');
  btnMore.id = 'btn-more';
  const barEl = document.createElement('div');
  barEl.id = 'bookmarks-bar';
  const overlayEl = document.createElement('div');
  overlayEl.id = 'bm-overlay';
  document.body.append(btnStar, btnMore, barEl, overlayEl);
  return { btnStar, btnMore, barEl, overlayEl };
}

beforeEach(() => {
  snap = {
    showBar: true,
    showBarExplicit: true,
    lastFolderId: 'bar',
    folders: [{ id: 'fld-1', parentId: 'bar', title: 'Tools', order: 0, createdAt: 1 }],
    entries: [
      { id: 'b-1', url: 'https://vitest.dev/', title: 'Vitest', source: 'user', parentId: 'bar', order: 1, createdAt: 2 },
      { id: 'b-2', url: 'https://nodejs.org/', title: 'Node', source: 'user', parentId: 'other', order: 0, createdAt: 3 },
    ],
  };
  window.cyberslots = {
    ...window.cyberslots,
    webBookmarkSnapshot: vi.fn(async () => snap),
    webBookmarkCreate: mockCreate,
    webBookmarkUpdate: mockUpdate,
    webBookmarkDelete: mockDelete,
    webBookmarkFolderCreate: vi.fn(async () => ({ ok: true, snapshot: snap })),
    webBookmarkFolderUpdate: vi.fn(async () => ({ ok: true, snapshot: snap })),
    webBookmarkFolderDelete: vi.fn(async () => ({ ok: true, snapshot: snap })),
    webBookmarkMove: vi.fn(async () => ({ ok: true, snapshot: snap })),
    webBookmarkSetBarVisible: mockSetBarVisible,
    webBookmarkOpenAll: mockOpenAll,
    webBookmarkImportHtml: mockImportHtml,
    webBookmarkExportHtml: mockExportHtml,
    webPopupBookmarkMenu: mockMenu,
    webPopupOverlay: mockOverlay,
    webNavigate: mockNavigate,
    webTabNew: mockTabNew,
    onWebBookmarksChanged: vi.fn((cb: (s: WebBookmarkSnapshot) => void) => {
      changedCb = cb;
      return () => {
        changedCb = null;
      };
    }),
    onWebPopupBookmarkAction: vi.fn((cb: (a: WebPopupBookmarkAction) => void) => {
      actionCb = cb;
      return () => {
        actionCb = null;
      };
    }),
  } as unknown as typeof window.cyberslots;
});

afterEach(async () => {
  await act(async () => {
    ctl?.destroy();
    ctl = null;
  });
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('popupBookmarks', () => {
  it('popup 新增 HTML/TS 严禁使用原生 title 属性或原生 <select>', () => {
    const files = [
      'src/renderer/popup.html',
      'src/renderer/src/popup/main.ts',
      'src/renderer/src/popup/popupBookmarks.ts',
      'src/renderer/src/popup/popupBookmarksI18n.ts',
    ];
    for (const rel of files) {
      const content = readFileSync(resolve(process.cwd(), rel), 'utf8');
      expect(content).not.toMatch(/\.title\s*=/);
      expect(content).not.toMatch(/setAttribute\(['"]title/);
      expect(content).not.toMatch(/createElement\(['"]select['"]\)/i);
    }
    const html = readFileSync(resolve(process.cwd(), 'src/renderer/popup.html'), 'utf8');
    expect(html).not.toMatch(/\stitle=/);
    expect(html).not.toMatch(/<select[\s>]/i);
  });

  it('渲染弹出窗书签栏，支持文件夹下拉、书签点击/中键新标签、右键上下文菜单与显隐广播同步', async () => {
    const dom = setupDom();
    await act(async () => {
      ctl = initPopupBookmarks({ sessionId: SID, initialLang: 'zh', ...dom });
      await Promise.resolve();
    });

    expect(dom.barEl.hidden).toBe(false);
    expect(dom.barEl.textContent).toContain('Tools');
    expect(dom.barEl.textContent).toContain('Vitest');
    expect(dom.barEl.textContent).toContain(POPUP_BOOKMARKS_I18N.zh.otherRoot);

    const fldBtn = [...dom.barEl.querySelectorAll('button')].find((b) => b.textContent === 'Tools')!;
    await act(async () => {
      fldBtn.click();
    });
    expect(mockMenu).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SID, kind: 'folder', folderId: 'fld-1' }));

    const bmBtn = [...dom.barEl.querySelectorAll('button')].find((b) => b.textContent === 'Vitest')!;
    await act(async () => {
      bmBtn.click();
    });
    expect(mockNavigate).toHaveBeenCalledWith(SID, 'https://vitest.dev/');

    await act(async () => {
      bmBtn.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    });
    expect(mockTabNew).toHaveBeenCalledWith(SID, 'https://vitest.dev/');

    await act(async () => {
      bmBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 25, clientY: 90 }));
    });
    expect(mockMenu).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SID, kind: 'context', targetType: 'bookmark', targetId: 'b-1' }),
    );

    await act(async () => {
      changedCb?.({ ...snap, showBar: false });
    });
    expect(dom.barEl.hidden).toBe(true);
  });

  it('点击星标加入书签并遮罩编辑，保存与 Esc 关闭均成对恢复 WCV view', async () => {
    const dom = setupDom();
    await act(async () => {
      ctl = initPopupBookmarks({ sessionId: SID, initialLang: 'en', ...dom });
      await Promise.resolve();
    });

    ctl!.updatePage('https://react.dev', 'React');
    expect(dom.btnStar.hidden).toBe(false);
    expect(dom.btnStar.classList.contains('bookmarked')).toBe(false);

    await act(async () => {
      await ctl!.handleStarOrShortcut();
    });
    expect(mockCreate).toHaveBeenCalledWith({
      url: 'https://react.dev/',
      title: 'React',
      parentId: 'bar',
    });
    expect(dom.btnStar.classList.contains('bookmarked')).toBe(true);
    expect(mockOverlay).toHaveBeenCalledWith(SID, true);
    expect(dom.overlayEl.classList.contains('show')).toBe(true);

    const form = dom.overlayEl.querySelector('form')!;
    const inputs = form.querySelectorAll<HTMLInputElement>('input[type="text"]');
    inputs[0]!.value = 'React Docs';
    inputs[1]!.value = 'https://react.dev/learn';
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'React Docs', url: 'https://react.dev/learn' }),
    );
    expect(mockOverlay).toHaveBeenCalledWith(SID, false);
    expect(dom.overlayEl.classList.contains('show')).toBe(false);

    // 主进程下发 open-manager 动作打开管理器，打开期间触发 popupOverlay(true) 阻断 Agent，关闭后恢复 false
    mockOverlay.mockClear();
    await act(async () => {
      actionCb?.({ sessionId: SID, action: 'open-manager', folderId: 'bar' });
    });
    expect(ctl!.isModalOpen()).toBe(true);
    expect(dom.overlayEl.textContent).toContain(POPUP_BOOKMARKS_I18N.en.managerTitle);
    expect(mockOverlay).toHaveBeenCalledWith(SID, true);
    await act(async () => {
      ctl!.closeModal();
    });
    expect(ctl!.isModalOpen()).toBe(false);
    expect(mockOverlay).toHaveBeenCalledWith(SID, false);
  });

  it('macOS 显示 Cmd+D 提示、内联建文件夹按 Enter 不提交外层表单、防双击重入与超限导入提示', async () => {
    expect(popupBookmarkMessages('en', 'darwin').addBookmarkTip).toContain('Cmd+D');
    expect(popupBookmarkMessages('zh', 'win32').addBookmarkTip).toContain('Ctrl+D');

    let resolveCreate: ((v: { ok: boolean; snapshot: WebBookmarkSnapshot; createdId?: string }) => void) | null = null;
    const mockFolderCreate = vi.fn(
      () =>
        new Promise<{ ok: boolean; snapshot: WebBookmarkSnapshot; createdId?: string }>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const mockImportHtml = vi.fn(async () => ({ ok: false, error: 'file-too-large' as const, added: 0, snapshot: snap }));
    window.cyberslots = {
      ...window.cyberslots,
      webBookmarkFolderCreate: mockFolderCreate,
      webBookmarkImportHtml: mockImportHtml,
    } as unknown as typeof window.cyberslots;

    const dom = setupDom();
    await act(async () => {
      ctl = initPopupBookmarks({ sessionId: SID, initialLang: 'zh', ...dom });
      await Promise.resolve();
    });

    await act(async () => {
      actionCb?.({ sessionId: SID, action: 'add-bookmark', parentId: 'bar', url: 'https://go.dev/', title: 'Go' });
    });
    const newFldLink = dom.overlayEl.querySelector<HTMLButtonElement>('.bm-link')!;
    await act(async () => {
      newFldLink.click();
    });
    const inlineInput = dom.overlayEl.querySelector<HTMLInputElement>('.bm-inline-folder input')!;
    inlineInput.value = 'Langs';

    // 连续两次 Enter 只发送一次 folderCreate，且绝不触发外层 bookmarkCreate
    await act(async () => {
      inlineInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      inlineInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockFolderCreate).toHaveBeenCalledTimes(1);

    await act(async () => {
      const nextSnap: WebBookmarkSnapshot = {
        ...snap,
        folders: [...snap.folders, { id: 'fld-langs', parentId: 'bar', title: 'Langs', order: 2, createdAt: 99 }],
      };
      snap = nextSnap;
      resolveCreate?.({ ok: true, snapshot: nextSnap, createdId: 'fld-langs' });
      await Promise.resolve();
    });
    expect(ctl!.isModalOpen()).toBe(true);

    // 切到管理器测试超限导入报错展示
    await act(async () => {
      ctl!.closeModal();
      ctl!.openManager('bar');
    });
    const impBtn = [...dom.overlayEl.querySelectorAll('button')].find(
      (b) => b.textContent === POPUP_BOOKMARKS_I18N.zh.btnImportHtml,
    )!;
    await act(async () => {
      impBtn.click();
    });
    expect(dom.overlayEl.textContent).toContain(POPUP_BOOKMARKS_I18N.zh.importTooLarge);
  });

  it('内联建文件夹提交期间禁用外层保存防并发、星标/导入导出竞态切窗不覆盖、导出锁定与切栏锁定报错回滚', async () => {
    let resolveFolderCreate: ((v: { ok: boolean; snapshot: WebBookmarkSnapshot; createdId?: string }) => void) | null = null;
    const mockFolderCreate = vi.fn(
      () =>
        new Promise<{ ok: boolean; snapshot: WebBookmarkSnapshot; createdId?: string }>((resolve) => {
          resolveFolderCreate = resolve;
        }),
    );
    window.cyberslots = {
      ...window.cyberslots,
      webBookmarkFolderCreate: mockFolderCreate,
    } as unknown as typeof window.cyberslots;

    const mockShowHint = vi.fn();
    const dom = setupDom();
    await act(async () => {
      ctl = initPopupBookmarks({ sessionId: SID, initialLang: 'zh', ...dom, showHint: mockShowHint });
      await Promise.resolve();
    });
    ctl!.updatePage('https://rust-lang.org/', 'Rust');

    // 1) inlineBusy 期间禁用外层提交按钮并拦住外层表单提交
    await act(async () => {
      actionCb?.({ sessionId: SID, action: 'add-bookmark', parentId: 'bar', url: 'https://rust-lang.org/', title: 'Rust' });
    });
    await act(async () => {
      dom.overlayEl.querySelector<HTMLButtonElement>('.bm-link')!.click();
    });
    const inlineInput = dom.overlayEl.querySelector<HTMLInputElement>('.bm-inline-folder input')!;
    inlineInput.value = 'Sys';
    await act(async () => {
      inlineInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    const saveBtn = dom.overlayEl.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
    expect(saveBtn.disabled).toBe(true);
    await act(async () => {
      dom.overlayEl.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mockFolderCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate).not.toHaveBeenCalled();
    await act(async () => {
      resolveFolderCreate?.({ ok: true, snapshot: snap, createdId: 'fld-sys' });
      await Promise.resolve();
    });
    ctl!.closeModal();

    // 2) 星标创建未落盘前切去管理器：星标回调到达时不得打断并覆盖管理器
    let resolveStar: ((v: { ok: boolean; snapshot: WebBookmarkSnapshot; createdId: string }) => void) | null = null;
    mockCreate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStar = resolve;
        }),
    );
    let starPromise: Promise<void>;
    await act(async () => {
      starPromise = ctl!.handleStarOrShortcut();
    });
    await act(async () => {
      ctl!.openManager('bar');
    });
    expect(dom.overlayEl.textContent).toContain(POPUP_BOOKMARKS_I18N.zh.managerTitle);
    await act(async () => {
      resolveStar?.({
        ok: true,
        snapshot: {
          ...snap,
          entries: [...snap.entries, { id: 'b-rust', url: 'https://rust-lang.org/', title: 'Rust', source: 'user', parentId: 'bar', order: 2, createdAt: 9 }],
        },
        createdId: 'b-rust',
      });
      await starPromise!;
    });
    expect(dom.overlayEl.textContent).toContain(POPUP_BOOKMARKS_I18N.zh.managerTitle);
    expect(dom.overlayEl.textContent).not.toContain(POPUP_BOOKMARKS_I18N.zh.modalAddedTitle);

    // 3) 管理器导入异步期间切到添加书签表单：导入落地后不得覆盖正在填写的表单
    let resolveImport: ((v: { ok: boolean; added: number; snapshot: WebBookmarkSnapshot }) => void) | null = null;
    mockImportHtml.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve;
        }),
    );
    const impBtn = [...dom.overlayEl.querySelectorAll('button')].find(
      (b) => b.textContent === POPUP_BOOKMARKS_I18N.zh.btnImportHtml,
    )!;
    await act(async () => {
      impBtn.click();
    });
    const addBmBtn = [...dom.overlayEl.querySelectorAll('button')].find(
      (b) => b.textContent === `+ ${POPUP_BOOKMARKS_I18N.zh.btnAddBookmark}`,
    )!;
    await act(async () => {
      addBmBtn.click();
    });
    expect(dom.overlayEl.textContent).toContain(POPUP_BOOKMARKS_I18N.zh.modalNewTitle);
    await act(async () => {
      resolveImport?.({ ok: true, added: 1, snapshot: snap });
      await Promise.resolve();
    });
    expect(dom.overlayEl.textContent).toContain(POPUP_BOOKMARKS_I18N.zh.modalNewTitle);

    // 4) 管理器导出锁定显式报错，切栏返回 locked 时保持显示状态并走 showHint
    await act(async () => {
      ctl!.openManager('bar');
    });
    mockExportHtml.mockResolvedValueOnce({ ok: false, error: 'locked' } as never);
    const expBtn = [...dom.overlayEl.querySelectorAll('button')].find(
      (b) => b.textContent === POPUP_BOOKMARKS_I18N.zh.btnExportHtml,
    )!;
    await act(async () => {
      expBtn.click();
    });
    expect(dom.overlayEl.textContent).toContain(POPUP_BOOKMARKS_I18N.zh.errLocked);

    mockSetBarVisible.mockResolvedValueOnce({ ...snap, showBar: true, error: 'locked' });
    await act(async () => {
      await ctl!.toggleBar();
    });
    expect(dom.barEl.hidden).toBe(false);
    expect(mockShowHint).toHaveBeenCalledWith(POPUP_BOOKMARKS_I18N.zh.errLocked, dom.btnMore);

    // 5) 先触发 onWebBookmarksChanged 广播再 resolve HTML 导入：不自失效、保持搜索输入框存活并正常展示「已导入 N 条」
    const searchElBefore = dom.overlayEl.querySelector<HTMLInputElement>('.bm-mgr-search')!;
    let resolveImported!: (v: { ok: boolean; added: number; snapshot: WebBookmarkSnapshot }) => void;
    mockImportHtml.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveImported = resolve;
        }),
    );
    const impBtn2 = [...dom.overlayEl.querySelectorAll('button')].find(
      (b) => b.textContent === POPUP_BOOKMARKS_I18N.zh.btnImportHtml,
    )!;
    await act(async () => {
      impBtn2.click();
    });
    const pushedSnap: WebBookmarkSnapshot = {
      ...snap,
      entries: [
        ...snap.entries,
        { id: 'b-push', url: 'https://pushed.example/', title: 'PushedSite', source: 'user', parentId: 'bar', order: 2, createdAt: 99 },
      ],
    };
    await act(async () => {
      changedCb?.(pushedSnap);
    });
    expect(dom.overlayEl.querySelector('.bm-mgr-search')).toBe(searchElBefore);
    expect(dom.overlayEl.textContent).toContain('PushedSite');
    await act(async () => {
      resolveImported({ ok: true, added: 1, snapshot: pushedSnap });
      await Promise.resolve();
    });
    expect(dom.overlayEl.textContent).toContain(POPUP_BOOKMARKS_I18N.zh.importDone.replace('{n}', '1'));

    // 管理器内直接删除失败（locked）显示锁定提示
    mockDelete.mockResolvedValueOnce({ ok: false, error: 'locked', snapshot: pushedSnap } as never);
    const vitestRow = [...dom.overlayEl.querySelectorAll('.bm-list-row')].find((row) =>
      row.textContent?.includes('Vitest'),
    )!;
    const delRowBtn = [...vitestRow.querySelectorAll('button')].find(
      (b) => b.textContent === POPUP_BOOKMARKS_I18N.zh.btnDelete,
    )! as HTMLButtonElement;
    await act(async () => {
      delRowBtn.click();
    });
    expect(dom.overlayEl.textContent).toContain(POPUP_BOOKMARKS_I18N.zh.errLocked);

    // 失败之后执行成功变更，旧错误提示必须清空
    await act(async () => {
      delRowBtn.click();
    });
    expect(dom.overlayEl.textContent).not.toContain(POPUP_BOOKMARKS_I18N.zh.errLocked);

    // 6) 原生菜单直接触发 mutation-error / html-import-result / html-export-result 经 hint 提示
    ctl!.closeModal();
    mockShowHint.mockClear();
    await act(async () => {
      actionCb?.({ sessionId: SID, action: 'mutation-error', error: 'locked' });
      actionCb?.({
        sessionId: SID,
        action: 'html-import-result',
        result: { ok: false, error: 'file-too-large', added: 0, snapshot: pushedSnap },
      });
      actionCb?.({
        sessionId: SID,
        action: 'html-export-result',
        result: { ok: true, count: 3 },
      });
    });
    expect(mockShowHint).toHaveBeenCalledWith(POPUP_BOOKMARKS_I18N.zh.errLocked, dom.btnMore);
    expect(mockShowHint).toHaveBeenCalledWith(POPUP_BOOKMARKS_I18N.zh.importTooLarge, dom.btnMore);
    expect(mockShowHint).toHaveBeenCalledWith(POPUP_BOOKMARKS_I18N.zh.exportDone.replace('{n}', '3'), dom.btnMore);
  });

  it('handleEscapeKey closes folder dropdown first without discarding form and reports dirty draft changes', async () => {
    const dom = setupDom();
    const onDirty = vi.fn();
    ctl = initPopupBookmarks({
      sessionId: SID,
      initialLang: 'zh',
      btnStar: dom.btnStar,
      btnMore: dom.btnMore,
      barEl: dom.barEl,
      overlayEl: dom.overlayEl,
      onDirtyChange: onDirty,
    });
    ctl.updatePage('https://docs.example/', 'Docs');
    await act(async () => {
      await ctl!.handleStarOrShortcut();
    });
    expect(ctl.isModalOpen()).toBe(true);

    const nameInput = dom.overlayEl.querySelector('input')!;
    nameInput.value = 'Edited';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(onDirty).toHaveBeenLastCalledWith(true);

    const dropBtn = dom.overlayEl.querySelector<HTMLButtonElement>('.bm-select-btn')!;
    const dropList = dom.overlayEl.querySelector<HTMLDivElement>('.bm-select-list')!;
    dropBtn.click();
    expect(dropList.hidden).toBe(false);

    // First Esc closes dropdown only; form stays open and input preserved
    expect(ctl.handleEscapeKey()).toBe(true);
    expect(dropList.hidden).toBe(true);
    expect(ctl.isModalOpen()).toBe(true);
    expect(nameInput.value).toBe('Edited');

    // Second Esc closes modal and resets dirty
    expect(ctl.handleEscapeKey()).toBe(true);
    expect(ctl.isModalOpen()).toBe(false);
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it('onModalLayout tracks form, manager, and null across modal open/close and onBarVisibleChange updates on toggleBar', async () => {
    const dom = setupDom();
    const layoutCalls: Array<'form' | 'manager' | null> = [];
    const barVisCalls: boolean[] = [];
    ctl = initPopupBookmarks({
      sessionId: SID,
      initialLang: 'zh',
      btnStar: dom.btnStar,
      btnMore: dom.btnMore,
      barEl: dom.barEl,
      overlayEl: dom.overlayEl,
      onModalLayout: (mode) => layoutCalls.push(mode),
      onBarVisibleChange: (vis) => barVisCalls.push(vis),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(barVisCalls.at(-1)).toBe(true);

    ctl.updatePage('https://example.com', 'Ex');
    await act(async () => {
      await ctl!.handleStarOrShortcut();
    });
    expect(layoutCalls.at(-1)).toBe('form');

    ctl.openManager('bar');
    expect(layoutCalls.at(-1)).toBe('manager');

    expect(ctl.handleEscapeKey()).toBe(true);
    expect(layoutCalls.at(-1)).toBeNull();

    await ctl.toggleBar();
    expect(barVisCalls.at(-1)).toBe(false);
  });

  it('表单内联新建文件夹重建下拉框后，改选目录仍触发 onDirtyChange(true)', async () => {
    const dom = setupDom();
    const onDirty = vi.fn();
    (window.cyberslots as unknown as { webBookmarkFolderCreate: ReturnType<typeof vi.fn> }).webBookmarkFolderCreate = vi.fn(
      async ({ title, parentId }: { title: string; parentId?: string }) => {
        const createdId = 'fld-new';
        snap = {
          ...snap,
          folders: [...snap.folders, { id: createdId, parentId: parentId ?? 'bar', title, order: 1, createdAt: 10 }],
        };
        return { ok: true, snapshot: snap, createdId };
      },
    );
    ctl = initPopupBookmarks({
      sessionId: SID,
      initialLang: 'zh',
      btnStar: dom.btnStar,
      btnMore: dom.btnMore,
      barEl: dom.barEl,
      overlayEl: dom.overlayEl,
      onDirtyChange: onDirty,
    });
    ctl.updatePage('https://inline-dirty.test/', 'Inline');
    await act(async () => {
      await ctl!.handleStarOrShortcut();
    });
    onDirty.mockClear();

    const addFolderBtn = dom.overlayEl.querySelector<HTMLButtonElement>('.bm-link')!;
    addFolderBtn.click();
    const inlineInput = dom.overlayEl.querySelector<HTMLInputElement>('.bm-inline-folder input')!;
    const inlineConfirm = dom.overlayEl.querySelector<HTMLButtonElement>('.bm-inline-folder .bm-btn-small.primary')!;
    inlineInput.value = 'SubFolder';
    await act(async () => {
      inlineConfirm.click();
    });

    // 切换重建后的目录选择下拉选项，必须继续报告脏草稿状态
    onDirty.mockClear();
    const rebuiltDropBtn = dom.overlayEl.querySelector<HTMLButtonElement>('.bm-select-btn')!;
    rebuiltDropBtn.click();
    const barOption = [...dom.overlayEl.querySelectorAll<HTMLButtonElement>('.bm-select-opt')].find(
      (o) => !o.classList.contains('active'),
    )!;
    barOption.click();
    expect(onDirty).toHaveBeenCalledWith(true);
  });
});
