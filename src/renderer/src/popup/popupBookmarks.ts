/**
 * 弹出窗书签条、星标添加/编辑浮层与双栏书签管理器（原生 TS，零 React，适配 WCV airspace）。
 *
 * 契约要点：
 *   1. 下拉菜单（文件夹展开、» 溢出、右键、··· 更多）走主进程原生 Menu.popup（webPopupBookmarkMenu），
 *      避免被下方 WebContentsView airspace 遮挡且保持网页持续可见。
 *   2. 模态框（#bm-overlay：添加/修改书签、新建/重命名文件夹、删除文件夹确认、书签管理器）
 *      停靠在右侧工作槽内，通过 onModalLayout 让主进程缩窄 WCV 保持网页永不 0×0 空白。
 *   3. 禁用原生 title 属性与原生 select 下拉（统一用 setPopupTip / unmountPopupTips 与自绘文件夹下拉列表）。
 *   4. 输入模态禁止点遮罩误关；纯确认框允许点遮罩取消。
 */
import {
  WEB_BOOKMARK_ROOT_BAR,
  WEB_BOOKMARK_ROOT_OTHER,
  type WebBookmark,
  type WebBookmarkFolder,
  type WebBookmarkHtmlExportResult,
  type WebBookmarkHtmlImportResult,
  type WebBookmarkMutationError,
  type WebBookmarkMutationResult,
  type WebBookmarkSnapshot,
  type WebPopupBookmarkAction,
  type WebShortcutEvent,
} from '@shared/webBrowser';
import {
  buildBookmarkChildrenMap,
  collectDescendantFolderIds,
  flattenBookmarkFolders,
  formatBookmarkFolderPath,
  isBookmarkRootId,
  normalizeBookmarkHttpUrl,
  normalizeFolderTitle,
  normalizeStrictHttpUrl,
  searchBookmarks,
  type BookmarkChildNode,
} from '@shared/bookmarks';
import { escapeHtml } from '@shared/text';
import { popupTipLines, setPopupTip, unmountPopupTips } from './popupTip';
import { popupBookmarkMessages, type PopupBookmarkMessages } from './popupBookmarksI18n';

const SVG_BOOKMARK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>';
const SVG_FOLDER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';
const SVG_CHEVRON_R = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 17 5-5-5-5"/><path d="m13 17 5-5-5-5"/></svg>';
const SVG_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

type ModalState =
  | { kind: 'added-bookmark'; bookmark: WebBookmark }
  | { kind: 'edit-bookmark'; bookmark: WebBookmark }
  | { kind: 'add-bookmark'; parentId: string; url: string; title: string }
  | { kind: 'add-folder'; parentId: string }
  | { kind: 'rename-folder'; folder: WebBookmarkFolder }
  | { kind: 'delete-folder'; folder: WebBookmarkFolder }
  | { kind: 'manager'; folderId: string };

export interface PopupBookmarksController {
  updatePage(url: string, title: string): void;
  updateLocale(lang: 'zh' | 'en'): void;
  handleStarOrShortcut(): Promise<void>;
  toggleBar(): Promise<void>;
  openManager(folderId?: string): void;
  handleShortcut(key: WebShortcutEvent['key'], focusAddress: () => void): void;
  isModalOpen(): boolean;
  closeModal(): void;
  handleEscapeKey(): boolean;
  destroy(): void;
}

export function initPopupBookmarks(params: {
  sessionId: string;
  initialLang: 'zh' | 'en';
  btnStar: HTMLButtonElement;
  btnMore: HTMLButtonElement;
  barEl: HTMLDivElement;
  overlayEl: HTMLDivElement;
  showHint?: (text: string, anchor: HTMLElement) => void;
  onModalLayout?: (mode: 'form' | 'manager' | null) => void;
  onBarVisibleChange?: (visible: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
}): PopupBookmarksController {
  const { sessionId, btnStar, btnMore, barEl, overlayEl, showHint, onModalLayout, onBarVisibleChange, onDirtyChange } = params;
  let lang: 'zh' | 'en' = params.initialLang;
  let loc: PopupBookmarkMessages = popupBookmarkMessages(lang);

  let snapshot: WebBookmarkSnapshot = {
    entries: [],
    folders: [],
    showBar: true,
    lastFolderId: WEB_BOOKMARK_ROOT_BAR,
  };
  let pageUrl = '';
  let pageTitle = '';
  let modal: ModalState | null = null;
  let modalToken = 0; // 用户打开/关闭/切换模态类型的导航代次；被动快照刷新不递增
  let starCreating = false;
  let starSeq = 0;
  let managerFolderId: string | null = null;
  let managerQuery = '';
  let managerNotice: string | null = null;
  let refreshManagerView: (() => void) | null = null;
  let expandedTreeIds = new Set<string>([WEB_BOOKMARK_ROOT_BAR, WEB_BOOKMARK_ROOT_OTHER]);

  let itemsWrapEl: HTMLDivElement | null = null;
  let barItemEls: Array<{ btn: HTMLButtonElement; idx: number }> = [];
  let overflowBtnEl: HTMLButtonElement | null = null;
  let visibleFitCount = 0;

  const errorText = (err?: WebBookmarkMutationError): string => {
    if (err === 'invalid-url') return loc.errInvalidUrl;
    if (err === 'invalid-title') return loc.errInvalidTitle;
    if (err === 'cycle' || err === 'invalid-parent') return loc.errCycle;
    if (err === 'cap-reached') return loc.errCapReached;
    if (err === 'locked') return loc.errLocked;
    if (err === 'persist-failed') return loc.errPersistFailed;
    return loc.errGeneric;
  };

  const formatImportNotice = (res: WebBookmarkHtmlImportResult): string => {
    if (!res.ok) {
      if (res.error === 'file-too-large') return loc.importTooLarge;
      if (res.error === 'locked') return loc.errLocked;
      return loc.importFailed;
    }
    return res.added > 0
      ? loc.importDone.replace('{n}', String(res.added))
      : loc.importNone;
  };

  const formatExportNotice = (res: WebBookmarkHtmlExportResult): string => {
    if (!res.ok) return res.error === 'locked' ? loc.errLocked : loc.exportFailed;
    return loc.exportDone.replace('{n}', String(res.count ?? 0));
  };

  const recomputeOverflow = (): void => {
    if (!itemsWrapEl || !overflowBtnEl || !snapshot.showBar) return;
    const w = itemsWrapEl.clientWidth;
    if (w <= 0) {
      overflowBtnEl.hidden = true;
      for (const it of barItemEls) it.btn.hidden = false;
      visibleFitCount = barItemEls.length;
      return;
    }
    overflowBtnEl.hidden = true;
    for (const it of barItemEls) it.btn.hidden = false;
    const reserve = 26;
    let used = 0;
    let fit = 0;
    for (let i = 0; i < barItemEls.length; i++) {
      const btn = barItemEls[i]!.btn;
      const bw = Math.ceil(btn.getBoundingClientRect().width || btn.offsetWidth || 88) + 2;
      const limit = i < barItemEls.length - 1 ? w - reserve : w;
      if (used + bw > limit) break;
      used += bw;
      fit = i + 1;
    }
    visibleFitCount = fit;
    for (let i = 0; i < barItemEls.length; i++) {
      barItemEls[i]!.btn.hidden = i >= fit;
    }
    overflowBtnEl.hidden = fit >= barItemEls.length;
  };

  const updateStarButton = (): void => {
    const safeUrl = normalizeStrictHttpUrl(pageUrl);
    btnStar.hidden = !safeUrl;
    if (!safeUrl) return;
    const existing = snapshot.entries.find((e) => normalizeStrictHttpUrl(e.url) === safeUrl);
    btnStar.classList.toggle('bookmarked', !!existing);
    setPopupTip(btnStar, existing ? loc.editBookmarkTip : loc.addBookmarkTip);
  };

  const renderBar = (): void => {
    barEl.hidden = !snapshot.showBar;
    onBarVisibleChange?.(snapshot.showBar);
    unmountPopupTips(barEl);
    barEl.replaceChildren();
    itemsWrapEl = null;
    barItemEls = [];
    overflowBtnEl = null;
    if (!snapshot.showBar) return;

    const childrenMap = buildBookmarkChildrenMap(snapshot.entries, snapshot.folders);
    const barItems = childrenMap.get(WEB_BOOKMARK_ROOT_BAR) ?? [];
    const otherItems = childrenMap.get(WEB_BOOKMARK_ROOT_OTHER) ?? [];

    if (barItems.length === 0 && otherItems.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'bm-empty';
      empty.textContent = loc.barEmpty;
      barEl.appendChild(empty);
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'bm-items';
    itemsWrapEl = wrap;

    barItems.forEach((node: BookmarkChildNode, idx: number) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = node.nodeType === 'folder' ? 'bm-btn bm-folder' : 'bm-btn bm-item';
      const iconSpan = document.createElement('span');
      iconSpan.className = 'bm-ico';
      iconSpan.innerHTML = node.nodeType === 'folder' ? SVG_FOLDER : SVG_BOOKMARK;
      const labelSpan = document.createElement('span');
      labelSpan.className = 'bm-lbl';

      if (node.nodeType === 'folder') {
        const f = node.folder;
        labelSpan.textContent = f.title;
        btn.append(iconSpan, labelSpan);
        setPopupTip(btn, f.title);
        btn.addEventListener('click', () => {
          const r = btn.getBoundingClientRect();
          void window.cyberslots.webPopupBookmarkMenu?.({
            sessionId,
            kind: 'folder',
            folderId: f.id,
            x: r.left,
            y: r.bottom + 2,
          });
        });
        btn.addEventListener('auxclick', (e) => {
          if (e.button === 1) {
            e.preventDefault();
            void window.cyberslots.webBookmarkOpenAll?.(sessionId, f.id);
          }
        });
        btn.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          void window.cyberslots.webPopupBookmarkMenu?.({
            sessionId,
            kind: 'context',
            targetType: 'folder',
            targetId: f.id,
            folderId: f.id,
            pageUrl,
            pageTitle,
            x: e.clientX,
            y: e.clientY,
          });
        });
      } else {
        const b = node.bookmark;
        labelSpan.textContent = b.title;
        btn.append(iconSpan, labelSpan);
        setPopupTip(btn, popupTipLines(b.title, b.url));
        btn.addEventListener('click', (e) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey) {
            void window.cyberslots.webTabNew?.(sessionId, b.url);
          } else {
            void window.cyberslots.webNavigate?.(sessionId, b.url);
          }
        });
        btn.addEventListener('auxclick', (e) => {
          if (e.button === 1) {
            e.preventDefault();
            void window.cyberslots.webTabNew?.(sessionId, b.url);
          }
        });
        btn.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          void window.cyberslots.webPopupBookmarkMenu?.({
            sessionId,
            kind: 'context',
            targetType: 'bookmark',
            targetId: b.id,
            folderId: b.parentId ?? WEB_BOOKMARK_ROOT_BAR,
            pageUrl,
            pageTitle,
            x: e.clientX,
            y: e.clientY,
          });
        });
      }
      wrap.appendChild(btn);
      barItemEls.push({ btn, idx });
    });

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'bm-btn bm-overflow';
    moreBtn.hidden = true;
    moreBtn.innerHTML = SVG_CHEVRON_R;
    setPopupTip(moreBtn, loc.overflowTip);
    moreBtn.addEventListener('click', () => {
      const r = moreBtn.getBoundingClientRect();
      void window.cyberslots.webPopupBookmarkMenu?.({
        sessionId,
        kind: 'overflow',
        fromIndex: visibleFitCount,
        x: r.left,
        y: r.bottom + 2,
      });
    });
    wrap.appendChild(moreBtn);
    overflowBtnEl = moreBtn;
    barEl.appendChild(wrap);

    if (otherItems.length > 0) {
      const otherBtn = document.createElement('button');
      otherBtn.type = 'button';
      otherBtn.className = 'bm-btn bm-other';
      otherBtn.innerHTML = `<span class="bm-ico">${SVG_FOLDER}</span><span class="bm-lbl">${escapeHtml(loc.otherRoot)}</span>`;
      setPopupTip(otherBtn, loc.otherRoot);
      otherBtn.addEventListener('click', () => {
        const r = otherBtn.getBoundingClientRect();
        void window.cyberslots.webPopupBookmarkMenu?.({
          sessionId,
          kind: 'folder',
          folderId: WEB_BOOKMARK_ROOT_OTHER,
          x: r.left,
          y: r.bottom + 2,
        });
      });
      otherBtn.addEventListener('auxclick', (e) => {
        if (e.button === 1) {
          e.preventDefault();
          void window.cyberslots.webBookmarkOpenAll?.(sessionId, WEB_BOOKMARK_ROOT_OTHER);
        }
      });
      otherBtn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void window.cyberslots.webPopupBookmarkMenu?.({
          sessionId,
          kind: 'context',
          targetType: 'folder',
          targetId: WEB_BOOKMARK_ROOT_OTHER,
          folderId: WEB_BOOKMARK_ROOT_OTHER,
          pageUrl,
          pageTitle,
          x: e.clientX,
          y: e.clientY,
        });
      });
      barEl.appendChild(otherBtn);
    }

    recomputeOverflow();
  };

  let activeDropdownClose: (() => boolean) | null = null;
  let lastReportedDirty = false;
  const setDirty = (dirty: boolean): void => {
    if (lastReportedDirty === dirty) return;
    lastReportedDirty = dirty;
    onDirtyChange?.(dirty);
  };

  let lastOverlayOpen = false;
  const setOverlayVisible = (show: boolean): void => {
    overlayEl.classList.toggle('show', show);
    const mode = show && modal ? (modal.kind === 'manager' ? 'manager' : 'form') : null;
    onModalLayout?.(mode);
    if (lastOverlayOpen !== show) {
      lastOverlayOpen = show;
      void window.cyberslots?.webPopupOverlay?.(sessionId, show)?.catch(() => undefined);
    }
  };

  const closeModal = (): void => {
    activeDropdownClose = null;
    setDirty(false);
    if (!modal) return;
    modalToken += 1;
    starSeq += 1;
    refreshManagerView = null;
    if (managerFolderId && modal.kind !== 'manager') {
      modal = { kind: 'manager', folderId: managerFolderId };
      renderModal();
      return;
    }
    modal = null;
    managerFolderId = null;
    managerQuery = '';
    managerNotice = null;
    unmountPopupTips(overlayEl);
    overlayEl.replaceChildren();
    setOverlayVisible(false);
  };

  const buildFolderDropdown = (
    initialId: string,
    excludeFolderId: string | undefined,
    onChange: (id: string) => void,
  ): { root: HTMLDivElement; setSelected: (id: string) => void; getSelected: () => string } => {
    const opts = flattenBookmarkFolders(
      snapshot.folders,
      { bar: loc.barRoot, other: loc.otherRoot },
      excludeFolderId,
    );
    let selectedId = opts.some((o) => o.id === initialId) ? initialId : WEB_BOOKMARK_ROOT_BAR;
    let openList = false;

    const wrap = document.createElement('div');
    wrap.className = 'bm-select';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'bm-select-btn';

    const list = document.createElement('div');
    list.className = 'bm-select-list';
    list.hidden = true;

    const syncLabel = (): void => {
      const found = opts.find((o) => o.id === selectedId) ?? opts[0];
      trigger.textContent = found ? found.title : loc.barRoot;
    };

    for (const o of opts) {
      const optBtn = document.createElement('button');
      optBtn.type = 'button';
      optBtn.className = 'bm-select-opt';
      if (o.id === selectedId) optBtn.classList.add('active');
      const pad = isBookmarkRootId(o.id) ? 0 : Math.min(o.depth, 5) * 12;
      optBtn.style.paddingLeft = `${10 + pad}px`;
      optBtn.textContent = o.title;
      optBtn.addEventListener('click', () => {
        selectedId = o.id;
        syncLabel();
        for (const el of list.querySelectorAll('button')) el.classList.remove('active');
        optBtn.classList.add('active');
        openList = false;
        list.hidden = true;
        onChange(selectedId);
      });
      list.appendChild(optBtn);
    }

    syncLabel();
    trigger.addEventListener('click', () => {
      openList = !openList;
      list.hidden = !openList;
    });

    wrap.append(trigger, list);
    const closeIfOpen = (): boolean => {
      if (!openList) return false;
      openList = false;
      list.hidden = true;
      return true;
    };
    activeDropdownClose = closeIfOpen;
    return {
      root: wrap,
      setSelected: (id: string) => {
        selectedId = id;
        syncLabel();
        closeIfOpen();
      },
      getSelected: () => selectedId,
    };
  };

  const renderFormModal = (m: Exclude<ModalState, { kind: 'manager' | 'delete-folder' }>): void => {
    const card = document.createElement('div');
    card.className = 'bm-card';

    const isFolder = m.kind === 'add-folder' || m.kind === 'rename-folder';
    const canDelete = m.kind === 'added-bookmark' || m.kind === 'edit-bookmark';
    const headingText =
      m.kind === 'added-bookmark'
        ? loc.modalAddedTitle
        : m.kind === 'edit-bookmark'
          ? loc.modalEditTitle
          : m.kind === 'add-bookmark'
            ? loc.modalNewTitle
            : m.kind === 'add-folder'
              ? loc.modalNewFolderTitle
              : loc.modalRenameFolderTitle;

    const head = document.createElement('div');
    head.className = 'bm-head';
    const headTitle = document.createElement('span');
    headTitle.textContent = headingText;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'bm-x';
    closeBtn.innerHTML = SVG_CLOSE;
    closeBtn.setAttribute('aria-label', loc.btnCancel);
    setPopupTip(closeBtn, loc.btnCancel);
    closeBtn.addEventListener('click', closeModal);
    head.append(headTitle, closeBtn);

    const form = document.createElement('form');
    form.className = 'bm-body';

    const nameRow = document.createElement('label');
    nameRow.className = 'bm-field';
    const nameLbl = document.createElement('span');
    nameLbl.textContent = isFolder ? loc.labelFolderName : loc.labelName;
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.value =
      m.kind === 'added-bookmark' || m.kind === 'edit-bookmark'
        ? m.bookmark.title
        : m.kind === 'add-bookmark'
          ? m.title
          : m.kind === 'rename-folder'
            ? m.folder.title
            : '';
    nameInput.addEventListener('input', () => setDirty(true));
    nameRow.append(nameLbl, nameInput);
    form.appendChild(nameRow);

    let urlInput: HTMLInputElement | null = null;
    if (!isFolder) {
      const urlRow = document.createElement('label');
      urlRow.className = 'bm-field';
      const urlLbl = document.createElement('span');
      urlLbl.textContent = loc.labelUrl;
      urlInput = document.createElement('input');
      urlInput.type = 'text';
      urlInput.spellcheck = false;
      urlInput.value = m.kind === 'add-bookmark' ? m.url : m.bookmark.url;
      urlInput.addEventListener('input', () => setDirty(true));
      urlRow.append(urlLbl, urlInput);
      form.appendChild(urlRow);
    }

    const folderRow = document.createElement('div');
    folderRow.className = 'bm-field';
    const folderTop = document.createElement('div');
    folderTop.className = 'bm-field-top';
    const folderLbl = document.createElement('span');
    folderLbl.textContent = loc.labelFolder;
    folderTop.appendChild(folderLbl);

    const initialParent =
      m.kind === 'added-bookmark' || m.kind === 'edit-bookmark'
        ? (m.bookmark.parentId ?? WEB_BOOKMARK_ROOT_BAR)
        : m.kind === 'rename-folder'
          ? m.folder.parentId
          : m.parentId;
    let selectedParentId = initialParent;
    let dropdown = buildFolderDropdown(
      selectedParentId,
      m.kind === 'rename-folder' ? m.folder.id : undefined,
      (id) => {
        selectedParentId = id;
        setDirty(true);
      },
    );

    const inlineWrap = document.createElement('div');
    inlineWrap.className = 'bm-inline-folder';
    inlineWrap.hidden = true;
    const inlineInput = document.createElement('input');
    inlineInput.type = 'text';
    inlineInput.placeholder = loc.labelFolderName;
    const inlineOk = document.createElement('button');
    inlineOk.type = 'button';
    inlineOk.className = 'bm-btn-small primary';
    inlineOk.textContent = loc.btnDone;
    const inlineCancel = document.createElement('button');
    inlineCancel.type = 'button';
    inlineCancel.className = 'bm-btn-small';
    inlineCancel.textContent = loc.btnCancel;
    inlineWrap.append(inlineInput, inlineOk, inlineCancel);

    if (!isFolder) {
      const newFldBtn = document.createElement('button');
      newFldBtn.type = 'button';
      newFldBtn.className = 'bm-link';
      newFldBtn.textContent = `+ ${loc.inlineNewFolder}`;
      newFldBtn.addEventListener('click', () => {
        inlineWrap.hidden = false;
        inlineInput.focus();
      });
      folderTop.appendChild(newFldBtn);
    }

    const errBox = document.createElement('div');
    errBox.className = 'bm-err';
    errBox.hidden = true;

    let formBusy = false;
    let inlineBusy = false;
    let delBtnRef: HTMLButtonElement | null = null;
    let saveBtnRef: HTMLButtonElement | null = null;

    const isAnyBusy = (): boolean => formBusy || inlineBusy;
    const syncDisabled = (): void => {
      const busy = isAnyBusy();
      if (saveBtnRef) saveBtnRef.disabled = busy;
      if (delBtnRef) delBtnRef.disabled = busy;
      inlineOk.disabled = busy;
    };

    const runInlineCreate = async (): Promise<void> => {
      if (isAnyBusy()) return;
      const clean = normalizeFolderTitle(inlineInput.value);
      if (!clean) {
        errBox.textContent = loc.errInvalidTitle;
        errBox.hidden = false;
        return;
      }
      const token = modalToken;
      inlineBusy = true;
      syncDisabled();
      try {
        const res = await window.cyberslots.webBookmarkFolderCreate?.({
          title: clean,
          parentId: selectedParentId,
        });
        if (token !== modalToken) return;
        if (!res?.ok) {
          errBox.textContent = errorText(res?.error);
          errBox.hidden = false;
          return;
        }
        applySnapshot(res.snapshot);
        if (res.createdId) selectedParentId = res.createdId;
        const nextDrop = buildFolderDropdown(selectedParentId, undefined, (id) => {
          selectedParentId = id;
          setDirty(true);
        });
        dropdown.root.replaceWith(nextDrop.root);
        dropdown = nextDrop;
        inlineWrap.hidden = true;
        inlineInput.value = '';
        errBox.hidden = true;
      } finally {
        inlineBusy = false;
        syncDisabled();
      }
    };

    inlineCancel.addEventListener('click', () => {
      inlineWrap.hidden = true;
      inlineInput.value = '';
    });
    inlineInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (e.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        void runInlineCreate();
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        inlineWrap.hidden = true;
        inlineInput.value = '';
      }
    });
    inlineOk.addEventListener('click', () => {
      void runInlineCreate();
    });

    folderRow.append(folderTop, dropdown.root, inlineWrap);
    form.append(folderRow, errBox);

    const foot = document.createElement('div');
    foot.className = 'bm-foot';
    if (canDelete) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'bm-btn-danger';
      delBtn.textContent = loc.btnDelete;
      delBtn.addEventListener('click', async () => {
        if (isAnyBusy()) return;
        const token = modalToken;
        formBusy = true;
        syncDisabled();
        try {
          const res = await window.cyberslots.webBookmarkDelete?.(m.bookmark.id);
          if (token !== modalToken) return;
          if (res && !res.ok) {
            errBox.textContent = errorText(res.error);
            errBox.hidden = false;
            return;
          }
          managerNotice = null;
          if (res) applySnapshot(res.snapshot);
          closeModal();
        } finally {
          formBusy = false;
          syncDisabled();
        }
      });
      delBtnRef = delBtn;
      foot.appendChild(delBtn);
    }
    const rightGroup = document.createElement('div');
    rightGroup.className = 'bm-foot-right';
    if (m.kind !== 'added-bookmark') {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'bm-btn-secondary';
      cancelBtn.textContent = loc.btnCancel;
      cancelBtn.addEventListener('click', closeModal);
      rightGroup.appendChild(cancelBtn);
    }
    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'bm-btn-primary';
    saveBtn.textContent = loc.btnDone;
    saveBtnRef = saveBtn;
    rightGroup.appendChild(saveBtn);
    foot.appendChild(rightGroup);
    form.appendChild(foot);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (isAnyBusy()) return;
      errBox.hidden = true;
      const token = modalToken;
      if (m.kind === 'add-folder' || m.kind === 'rename-folder') {
        const clean = normalizeFolderTitle(nameInput.value);
        if (!clean) {
          errBox.textContent = loc.errInvalidTitle;
          errBox.hidden = false;
          return;
        }
        formBusy = true;
        syncDisabled();
        try {
          const res =
            m.kind === 'add-folder'
              ? await window.cyberslots.webBookmarkFolderCreate?.({ title: clean, parentId: selectedParentId })
              : await window.cyberslots.webBookmarkFolderUpdate?.({
                  id: m.folder.id,
                  title: clean,
                  parentId: selectedParentId,
                });
          if (token !== modalToken) return;
          if (res && !res.ok) {
            errBox.textContent = errorText(res.error);
            errBox.hidden = false;
            return;
          }
          managerNotice = null;
          if (res) applySnapshot(res.snapshot);
          closeModal();
        } finally {
          formBusy = false;
          syncDisabled();
        }
        return;
      }

      const normUrl = normalizeBookmarkHttpUrl(urlInput?.value ?? '');
      if (!normUrl) {
        errBox.textContent = loc.errInvalidUrl;
        errBox.hidden = false;
        return;
      }
      const cleanTitle = nameInput.value.trim() || normUrl;
      formBusy = true;
      syncDisabled();
      try {
        const res =
          m.kind === 'add-bookmark'
            ? await window.cyberslots.webBookmarkCreate?.({
                url: normUrl,
                title: cleanTitle,
                parentId: selectedParentId,
              })
            : await window.cyberslots.webBookmarkUpdate?.({
                id: m.bookmark.id,
                title: cleanTitle,
                url: normUrl,
                parentId: selectedParentId,
              });
        if (token !== modalToken) return;
        if (res && !res.ok) {
          errBox.textContent = errorText(res.error);
          errBox.hidden = false;
          return;
        }
        managerNotice = null;
        if (res) applySnapshot(res.snapshot);
        closeModal();
      } finally {
        formBusy = false;
        syncDisabled();
      }
    });

    card.append(head, form);
    overlayEl.appendChild(card);
    window.setTimeout(() => nameInput.focus(), 0);
  };

  const renderDeleteFolderConfirm = (folder: WebBookmarkFolder): void => {
    const affected = collectDescendantFolderIds(snapshot.folders, folder.id);
    const bmCount = snapshot.entries.filter((b) => affected.has(b.parentId ?? WEB_BOOKMARK_ROOT_BAR)).length;

    const card = document.createElement('div');
    card.className = 'bm-card';

    const head = document.createElement('div');
    head.className = 'bm-head';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = loc.confirmDeleteFolderTitle;
    const xBtn = document.createElement('button');
    xBtn.type = 'button';
    xBtn.className = 'bm-x';
    xBtn.innerHTML = SVG_CLOSE;
    setPopupTip(xBtn, loc.btnCancel);
    xBtn.addEventListener('click', closeModal);
    head.append(titleSpan, xBtn);

    const body = document.createElement('div');
    body.className = 'bm-body';
    const p = document.createElement('p');
    p.className = 'bm-confirm-desc';
    p.textContent = loc.confirmDeleteFolderDesc
      .replace('{name}', folder.title)
      .replace('{n}', String(bmCount))
      .replace('{m}', String(Math.max(0, affected.size - 1)));

    const errBox = document.createElement('div');
    errBox.className = 'bm-err';
    errBox.hidden = true;

    const foot = document.createElement('div');
    foot.className = 'bm-foot';
    const spacer = document.createElement('span');
    const right = document.createElement('div');
    right.className = 'bm-foot-right';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'bm-btn-secondary';
    cancelBtn.textContent = loc.btnCancel;
    cancelBtn.addEventListener('click', closeModal);
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'bm-btn-danger-solid';
    confirmBtn.textContent = loc.btnConfirmDelete;
    let delBusy = false;
    confirmBtn.addEventListener('click', async () => {
      if (delBusy) return;
      const token = modalToken;
      delBusy = true;
      confirmBtn.disabled = true;
      errBox.hidden = true;
      try {
        const res = await window.cyberslots.webBookmarkFolderDelete?.(folder.id);
        if (token !== modalToken) return;
        if (res && !res.ok) {
          errBox.textContent = errorText(res.error);
          errBox.hidden = false;
          return;
        }
        managerNotice = null;
        if (res) applySnapshot(res.snapshot);
        closeModal();
      } finally {
        delBusy = false;
        confirmBtn.disabled = false;
      }
    });
    right.append(cancelBtn, confirmBtn);
    foot.append(spacer, right);
    body.append(p, errBox, foot);
    card.append(head, body);
    overlayEl.appendChild(card);
  };

  const renderManagerModal = (selectedFolderId: string): void => {
    const resolveFolderId = (targetId: string): string =>
      isBookmarkRootId(targetId) || snapshot.folders.some((f) => f.id === targetId)
        ? targetId
        : WEB_BOOKMARK_ROOT_BAR;
    managerFolderId = resolveFolderId(selectedFolderId);

    const card = document.createElement('div');
    card.className = 'bm-card bm-manager';

    const head = document.createElement('div');
    head.className = 'bm-head bm-mgr-head';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'bm-mgr-title';
    titleSpan.textContent = loc.managerTitle;

    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'bm-mgr-search';
    searchInput.placeholder = loc.searchPlaceholder;
    searchInput.value = managerQuery;

    const actions = document.createElement('div');
    actions.className = 'bm-mgr-actions';

    const addBmBtn = document.createElement('button');
    addBmBtn.type = 'button';
    addBmBtn.className = 'bm-btn-small';
    addBmBtn.textContent = `+ ${loc.btnAddBookmark}`;
    addBmBtn.addEventListener('click', () => {
      const safe = normalizeStrictHttpUrl(pageUrl) ?? '';
      transitionModal({
        kind: 'add-bookmark',
        parentId: managerFolderId || WEB_BOOKMARK_ROOT_BAR,
        url: safe,
        title: pageTitle.trim() || safe,
      });
    });

    const addFldBtn = document.createElement('button');
    addFldBtn.type = 'button';
    addFldBtn.className = 'bm-btn-small';
    addFldBtn.textContent = `+ ${loc.btnAddFolder}`;
    addFldBtn.addEventListener('click', () => {
      transitionModal({ kind: 'add-folder', parentId: managerFolderId || WEB_BOOKMARK_ROOT_BAR });
    });

    const impBtn = document.createElement('button');
    impBtn.type = 'button';
    impBtn.className = 'bm-btn-small';
    impBtn.textContent = loc.btnImportHtml;
    impBtn.addEventListener('click', async () => {
      const token = modalToken;
      managerNotice = null;
      noticeEl.hidden = true;
      noticeEl.textContent = '';
      const res = await window.cyberslots.webBookmarkImportHtml?.();
      if (!res || res.canceled) return;
      if (token !== modalToken || modal?.kind !== 'manager') {
        if (res.ok) {
          snapshot = res.snapshot;
          updateStarButton();
          renderBar();
        }
        return;
      }
      managerNotice = formatImportNotice(res);
      applySnapshot(res.snapshot);
    });

    const expBtn = document.createElement('button');
    expBtn.type = 'button';
    expBtn.className = 'bm-btn-small';
    expBtn.textContent = loc.btnExportHtml;
    expBtn.addEventListener('click', async () => {
      const token = modalToken;
      managerNotice = null;
      noticeEl.hidden = true;
      noticeEl.textContent = '';
      const res = await window.cyberslots.webBookmarkExportHtml?.();
      if (!res || res.canceled) return;
      if (token !== modalToken || modal?.kind !== 'manager') return;
      managerNotice = formatExportNotice(res);
      refreshManagerView?.();
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'bm-x';
    closeBtn.innerHTML = SVG_CLOSE;
    closeBtn.setAttribute('aria-label', loc.btnClose);
    setPopupTip(closeBtn, loc.btnClose);
    closeBtn.addEventListener('click', () => {
      managerFolderId = null;
      closeModal();
    });

    actions.append(addBmBtn, addFldBtn, impBtn, expBtn, closeBtn);
    head.append(titleSpan, searchInput, actions);
    card.appendChild(head);

    const noticeEl = document.createElement('div');
    noticeEl.className = 'bm-notice';
    card.appendChild(noticeEl);

    const body = document.createElement('div');
    body.className = 'bm-mgr-body';
    const treeEl = document.createElement('div');
    treeEl.className = 'bm-mgr-tree';
    const listEl = document.createElement('div');
    listEl.className = 'bm-mgr-list';
    body.append(treeEl, listEl);
    card.appendChild(body);

    const rootLabels = { bar: loc.barRoot, other: loc.otherRoot };

    const runManagerMutation = async (p?: Promise<WebBookmarkMutationResult>): Promise<void> => {
      const token = modalToken;
      managerNotice = null;
      noticeEl.hidden = true;
      noticeEl.textContent = '';
      const res = await p;
      if (!res || token !== modalToken || modal?.kind !== 'manager') return;
      managerNotice = res.ok ? null : errorText(res.error);
      applySnapshot(res.snapshot);
    };

    const rebuildManagerContent = (): void => {
      const activeFolderId = resolveFolderId(
        modal?.kind === 'manager' ? modal.folderId : WEB_BOOKMARK_ROOT_BAR,
      );
      managerFolderId = activeFolderId;
      noticeEl.hidden = !managerNotice;
      noticeEl.textContent = managerNotice ?? '';

      const childrenMap = buildBookmarkChildrenMap(snapshot.entries, snapshot.folders);

      const renderListArea = (): void => {
        unmountPopupTips(listEl);
        listEl.replaceChildren();
        const q = managerQuery.trim();
        if (q) {
          const hits = searchBookmarks(snapshot.entries, snapshot.folders, q, rootLabels);
          if (hits.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'bm-mgr-empty';
            empty.textContent = loc.searchEmpty;
            listEl.appendChild(empty);
            return;
          }
          for (const hit of hits) {
            const row = document.createElement('div');
            row.className = 'bm-list-row';
            const info = document.createElement('button');
            info.type = 'button';
            info.className = 'bm-list-info';
            info.innerHTML = `<div class="bm-row-t">${escapeHtml(hit.bookmark.title)}</div><div class="bm-row-u">${escapeHtml(hit.folderPath)} · ${escapeHtml(hit.bookmark.url)}</div>`;
            info.addEventListener('click', () => {
              managerFolderId = null;
              closeModal();
              void window.cyberslots.webNavigate?.(sessionId, hit.bookmark.url);
            });
            const ops = makeBookmarkRowOps(hit.bookmark, undefined, -1, 0);
            row.append(info, ops);
            listEl.appendChild(row);
          }
          return;
        }

        const crumb = document.createElement('div');
        crumb.className = 'bm-mgr-crumb';
        crumb.textContent = formatBookmarkFolderPath(snapshot.folders, activeFolderId, rootLabels);
        listEl.appendChild(crumb);

        const children = childrenMap.get(activeFolderId) ?? [];
        if (children.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'bm-mgr-empty';
          empty.textContent = loc.folderEmpty;
          listEl.appendChild(empty);
          return;
        }
        children.forEach((node, idx) => {
          const row = document.createElement('div');
          row.className = 'bm-list-row';
          if (node.nodeType === 'folder') {
            const f = node.folder;
            const info = document.createElement('button');
            info.type = 'button';
            info.className = 'bm-list-info';
            info.innerHTML = `<div class="bm-row-t">[${escapeHtml(f.title)}]</div>`;
            info.addEventListener('click', () => {
              modal = { kind: 'manager', folderId: f.id };
              rebuildManagerContent();
            });
            const ops = document.createElement('div');
            ops.className = 'bm-row-ops';
            const upBtn = makeOrderBtn('↑', idx === 0, loc.actMoveUp, () => {
              void runManagerMutation(
                window.cyberslots.webBookmarkMove?.({
                  nodeType: 'folder',
                  id: f.id,
                  targetParentId: activeFolderId,
                  targetIndex: idx - 1,
                }),
              );
            });
            const dnBtn = makeOrderBtn('↓', idx === children.length - 1, loc.actMoveDown, () => {
              void runManagerMutation(
                window.cyberslots.webBookmarkMove?.({
                  nodeType: 'folder',
                  id: f.id,
                  targetParentId: activeFolderId,
                  targetIndex: idx + 1,
                }),
              );
            });
            const rnBtn = document.createElement('button');
            rnBtn.type = 'button';
            rnBtn.className = 'bm-mini';
            rnBtn.textContent = loc.actRename;
            rnBtn.addEventListener('click', () => {
              transitionModal({ kind: 'rename-folder', folder: f });
            });
            const dlBtn = document.createElement('button');
            dlBtn.type = 'button';
            dlBtn.className = 'bm-mini danger';
            dlBtn.textContent = loc.btnDelete;
            dlBtn.addEventListener('click', () => {
              transitionModal({ kind: 'delete-folder', folder: f });
            });
            ops.append(upBtn, dnBtn, rnBtn, dlBtn);
            row.append(info, ops);
          } else {
            const b = node.bookmark;
            const info = document.createElement('button');
            info.type = 'button';
            info.className = 'bm-list-info';
            info.innerHTML = `<div class="bm-row-t">${escapeHtml(b.title)}</div><div class="bm-row-u">${escapeHtml(b.url)}</div>`;
            info.addEventListener('click', () => {
              managerFolderId = null;
              closeModal();
              void window.cyberslots.webNavigate?.(sessionId, b.url);
            });
            const ops = makeBookmarkRowOps(b, activeFolderId, idx, children.length);
            row.append(info, ops);
          }
          listEl.appendChild(row);
        });
      };

      const makeOrderBtn = (
        glyph: string,
        disabled: boolean,
        tip: string,
        onClick: () => void,
      ): HTMLButtonElement => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bm-mini';
        btn.disabled = disabled;
        btn.textContent = glyph;
        setPopupTip(btn, tip);
        btn.addEventListener('click', onClick);
        return btn;
      };

      const makeBookmarkRowOps = (
        b: WebBookmark,
        parentId: string | undefined,
        idx: number,
        total: number,
      ): HTMLDivElement => {
        const ops = document.createElement('div');
        ops.className = 'bm-row-ops';
        if (parentId && idx >= 0) {
          ops.append(
            makeOrderBtn('↑', idx === 0, loc.actMoveUp, () => {
              void runManagerMutation(
                window.cyberslots.webBookmarkMove?.({
                  nodeType: 'bookmark',
                  id: b.id,
                  targetParentId: parentId,
                  targetIndex: idx - 1,
                }),
              );
            }),
            makeOrderBtn('↓', idx === total - 1, loc.actMoveDown, () => {
              void runManagerMutation(
                window.cyberslots.webBookmarkMove?.({
                  nodeType: 'bookmark',
                  id: b.id,
                  targetParentId: parentId,
                  targetIndex: idx + 1,
                }),
              );
            }),
          );
        }
        const tabBtn = document.createElement('button');
        tabBtn.type = 'button';
        tabBtn.className = 'bm-mini';
        tabBtn.textContent = '+Tab';
        setPopupTip(tabBtn, loc.actOpenNewTab);
        tabBtn.addEventListener('click', () => {
          managerFolderId = null;
          closeModal();
          void window.cyberslots.webTabNew?.(sessionId, b.url);
        });
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'bm-mini';
        copyBtn.textContent = loc.actCopyUrl;
        copyBtn.addEventListener('click', () => {
          void navigator.clipboard?.writeText?.(b.url).catch(() => undefined);
          if (showHint) showHint(loc.copiedHint, copyBtn);
        });
        const edBtn = document.createElement('button');
        edBtn.type = 'button';
        edBtn.className = 'bm-mini';
        edBtn.textContent = loc.actEdit;
        edBtn.addEventListener('click', () => {
          transitionModal({ kind: 'edit-bookmark', bookmark: b });
        });
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'bm-mini danger';
        dlBtn.textContent = loc.btnDelete;
        dlBtn.addEventListener('click', () => {
          void runManagerMutation(window.cyberslots.webBookmarkDelete?.(b.id));
        });
        ops.append(tabBtn, copyBtn, edBtn, dlBtn);
        return ops;
      };

      const buildTreeNode = (fid: string, label: string, depth: number): void => {
        const row = document.createElement('div');
        row.className = 'bm-tree-row';
        if (!managerQuery.trim() && activeFolderId === fid) row.classList.add('active');
        row.style.paddingLeft = `${8 + depth * 12}px`;

        const subFolders = (childrenMap.get(fid) ?? []).filter(
          (n): n is Extract<BookmarkChildNode, { nodeType: 'folder' }> => n.nodeType === 'folder',
        );
        const expBtnTree = document.createElement('button');
        expBtnTree.type = 'button';
        expBtnTree.className = 'bm-tree-exp';
        expBtnTree.textContent = subFolders.length > 0 ? (expandedTreeIds.has(fid) ? '▾' : '▸') : '';
        expBtnTree.addEventListener('click', (e) => {
          e.stopPropagation();
          if (expandedTreeIds.has(fid)) expandedTreeIds.delete(fid);
          else expandedTreeIds.add(fid);
          rebuildManagerContent();
        });

        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'bm-tree-lbl';
        pickBtn.textContent = label;
        pickBtn.addEventListener('click', () => {
          managerQuery = '';
          searchInput.value = '';
          modal = { kind: 'manager', folderId: fid };
          rebuildManagerContent();
        });
        row.append(expBtnTree, pickBtn);

        if (!isBookmarkRootId(fid)) {
          const fldObj = snapshot.folders.find((f) => f.id === fid);
          if (fldObj) {
            const ops = document.createElement('span');
            ops.className = 'bm-row-ops';
            const rnBtn = document.createElement('button');
            rnBtn.type = 'button';
            rnBtn.className = 'bm-mini';
            rnBtn.textContent = loc.actRename;
            rnBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              transitionModal({ kind: 'rename-folder', folder: fldObj });
            });
            const dlBtn = document.createElement('button');
            dlBtn.type = 'button';
            dlBtn.className = 'bm-mini danger';
            dlBtn.textContent = loc.btnDelete;
            dlBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              transitionModal({ kind: 'delete-folder', folder: fldObj });
            });
            ops.append(rnBtn, dlBtn);
            row.appendChild(ops);
          }
        }
        treeEl.appendChild(row);
        if (expandedTreeIds.has(fid)) {
          for (const sub of subFolders) buildTreeNode(sub.folder.id, sub.folder.title, depth + 1);
        }
      };

      unmountPopupTips(treeEl);
      treeEl.replaceChildren();
      buildTreeNode(WEB_BOOKMARK_ROOT_BAR, loc.barRoot, 0);
      buildTreeNode(WEB_BOOKMARK_ROOT_OTHER, loc.otherRoot, 0);
      renderListArea();
    };

    searchInput.addEventListener('input', () => {
      managerQuery = searchInput.value;
      rebuildManagerContent();
    });

    refreshManagerView = rebuildManagerContent;
    rebuildManagerContent();
    overlayEl.appendChild(card);
  };

  const renderModal = (): void => {
    refreshManagerView = null;
    unmountPopupTips(overlayEl);
    overlayEl.replaceChildren();
    if (!modal) {
      setOverlayVisible(false);
      return;
    }
    setOverlayVisible(true);
    if (modal.kind === 'manager') {
      renderManagerModal(modal.folderId);
    } else if (modal.kind === 'delete-folder') {
      renderDeleteFolderConfirm(modal.folder);
    } else {
      renderFormModal(modal);
    }
  };

  const transitionModal = (next: ModalState | null): void => {
    modalToken += 1;
    starSeq += 1;
    modal = next;
    refreshManagerView = null;
    renderModal();
  };

  const applySnapshot = (next: WebBookmarkSnapshot): void => {
    snapshot = next;
    updateStarButton();
    renderBar();
    if (modal?.kind === 'manager') {
      if (refreshManagerView) refreshManagerView();
      else renderModal();
    }
  };

  const handleStarOrShortcut = async (): Promise<void> => {
    if (starCreating) return;
    const safeUrl = normalizeStrictHttpUrl(pageUrl);
    if (!safeUrl) {
      transitionModal({
        kind: 'add-bookmark',
        parentId: snapshot.lastFolderId || WEB_BOOKMARK_ROOT_BAR,
        url: '',
        title: '',
      });
      return;
    }
    const existing = snapshot.entries.find((e) => normalizeStrictHttpUrl(e.url) === safeUrl);
    if (existing) {
      transitionModal({ kind: 'edit-bookmark', bookmark: existing });
      return;
    }
    const myStar = ++starSeq;
    const startToken = modalToken;
    starCreating = true;
    try {
      const res = await window.cyberslots.webBookmarkCreate?.({
        url: safeUrl,
        title: pageTitle.trim() || safeUrl,
        parentId: snapshot.lastFolderId || WEB_BOOKMARK_ROOT_BAR,
      });
      if (res) applySnapshot(res.snapshot);
      if (res && !res.ok) {
        if (showHint) showHint(errorText(res.error), btnStar);
        return;
      }
      if (myStar !== starSeq || startToken !== modalToken || modal !== null) return;
      const created = res?.createdId
        ? res.snapshot.entries.find((e) => e.id === res.createdId)
        : res?.snapshot.entries.find((e) => normalizeStrictHttpUrl(e.url) === safeUrl);
      if (created) {
        transitionModal({ kind: 'added-bookmark', bookmark: created });
      }
    } finally {
      starCreating = false;
    }
  };

  const toggleBar = async (): Promise<void> => {
    const snap = await window.cyberslots.webBookmarkSetBarVisible?.(!snapshot.showBar);
    if (snap) {
      applySnapshot(snap);
      if (snap.error && showHint) showHint(errorText(snap.error), btnMore);
    }
  };

  const openManager = (folderId?: string): void => {
    managerNotice = null;
    managerQuery = '';
    transitionModal({ kind: 'manager', folderId: folderId || snapshot.lastFolderId || WEB_BOOKMARK_ROOT_BAR });
  };

  const handleMenuAction = (action: WebPopupBookmarkAction): void => {
    if (action.action === 'open-manager') {
      openManager(action.folderId);
      return;
    }
    if (action.action === 'edit-bookmark') {
      const bm = snapshot.entries.find((e) => e.id === action.bookmarkId);
      if (bm) {
        transitionModal({ kind: 'edit-bookmark', bookmark: bm });
      }
      return;
    }
    if (action.action === 'add-bookmark') {
      transitionModal({
        kind: 'add-bookmark',
        parentId: action.parentId || WEB_BOOKMARK_ROOT_BAR,
        url: action.url ?? '',
        title: action.title ?? '',
      });
      return;
    }
    if (action.action === 'add-folder') {
      transitionModal({ kind: 'add-folder', parentId: action.parentId || WEB_BOOKMARK_ROOT_BAR });
      return;
    }
    if (action.action === 'rename-folder') {
      const fld = snapshot.folders.find((f) => f.id === action.folderId);
      if (fld) {
        transitionModal({ kind: 'rename-folder', folder: fld });
      }
      return;
    }
    if (action.action === 'delete-folder') {
      const fld = snapshot.folders.find((f) => f.id === action.folderId);
      if (fld) {
        transitionModal({ kind: 'delete-folder', folder: fld });
      }
      return;
    }
    if (action.action === 'mutation-error') {
      const msg = errorText(action.error);
      if (modal?.kind === 'manager') {
        managerNotice = msg;
        refreshManagerView?.();
      } else if (showHint) {
        showHint(msg, btnMore);
      }
      return;
    }
    if (action.action === 'html-import-result') {
      if (action.result.canceled) return;
      const msg = formatImportNotice(action.result);
      if (modal?.kind === 'manager') {
        managerNotice = msg;
        applySnapshot(action.result.snapshot);
      } else {
        applySnapshot(action.result.snapshot);
        if (showHint) showHint(msg, btnMore);
      }
      return;
    }
    if (action.action === 'html-export-result') {
      if (action.result.canceled) return;
      const msg = formatExportNotice(action.result);
      if (modal?.kind === 'manager') {
        managerNotice = msg;
        refreshManagerView?.();
      } else if (showHint) {
        showHint(msg, btnMore);
      }
    }
  };

  const onStarClick = (): void => {
    void handleStarOrShortcut();
  };
  const onMoreClick = (): void => {
    const r = btnMore.getBoundingClientRect();
    void window.cyberslots.webPopupBookmarkMenu?.({
      sessionId,
      kind: 'more',
      x: r.left,
      y: r.bottom + 4,
    });
  };
  const onBarContextMenu = (e: MouseEvent): void => {
    if (e.target !== barEl && !(e.target as HTMLElement).classList.contains('bm-empty')) return;
    e.preventDefault();
    void window.cyberslots.webPopupBookmarkMenu?.({
      sessionId,
      kind: 'context',
      targetType: 'bar',
      folderId: WEB_BOOKMARK_ROOT_BAR,
      pageUrl,
      pageTitle,
      x: e.clientX,
      y: e.clientY,
    });
  };
  const onOverlayClick = (e: MouseEvent): void => {
    // 只有非输入类纯确认框（delete-folder）允许点遮罩关闭，输入类禁止误关
    if (e.target === overlayEl && modal?.kind === 'delete-folder') closeModal();
  };
  const onResize = (): void => {
    recomputeOverflow();
  };

  btnStar.addEventListener('click', onStarClick);
  btnMore.addEventListener('click', onMoreClick);
  barEl.addEventListener('contextmenu', onBarContextMenu);
  overlayEl.addEventListener('click', onOverlayClick);
  window.addEventListener('resize', onResize);
  setPopupTip(btnMore, loc.moreTip);

  const unsubChanged = window.cyberslots.onWebBookmarksChanged?.((snap) => applySnapshot(snap));
  const unsubAction = window.cyberslots.onWebPopupBookmarkAction?.((a) => {
    if (a.sessionId === sessionId) handleMenuAction(a);
  });
  void window.cyberslots.webBookmarkSnapshot?.().then(applySnapshot).catch(() => undefined);

  return {
    updatePage: (url, title) => {
      pageUrl = url;
      pageTitle = title;
      updateStarButton();
    },
    updateLocale: (next) => {
      lang = next;
      loc = popupBookmarkMessages(lang);
      setPopupTip(btnMore, loc.moreTip);
      updateStarButton();
      renderBar();
      if (modal) renderModal();
    },
    handleStarOrShortcut,
    toggleBar,
    openManager,
    handleShortcut: (key, focusAddress) => {
      if (key === 'addressbar') focusAddress();
      else if (key === 'bookmark-add') void handleStarOrShortcut();
      else if (key === 'bookmark-bar-toggle') void toggleBar();
      else if (key === 'bookmark-manager') openManager();
    },
    isModalOpen: () => modal !== null,
    closeModal,
    handleEscapeKey: () => {
      if (activeDropdownClose?.()) return true;
      if (modal !== null) {
        closeModal();
        return true;
      }
      return false;
    },
    destroy: () => {
      if (lastOverlayOpen) {
        lastOverlayOpen = false;
        void window.cyberslots?.webPopupOverlay?.(sessionId, false)?.catch(() => undefined);
      }
      btnStar.removeEventListener('click', onStarClick);
      btnMore.removeEventListener('click', onMoreClick);
      barEl.removeEventListener('contextmenu', onBarContextMenu);
      overlayEl.removeEventListener('click', onOverlayClick);
      window.removeEventListener('resize', onResize);
      unsubChanged?.();
      unsubAction?.();
      unmountPopupTips(barEl);
      unmountPopupTips(overlayEl);
    },
  };
}
