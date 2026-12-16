/**
 * filePreviewHelpers — FilePreview 纯状态判定与快捷键仲裁函数。
 * 抽离纯逻辑：降低 FilePreview 组件分支复杂度并让 P0 守卫（直编模式归一、
 * 捕获阶段 Ctrl/Cmd+S 仲裁、外部改盘二进制/截断/脏草稿分类）可直接单测。
 */

import { computeLineDiff, EMPTY_LINE_DIFF, type LineDiff } from '@shared/diffRows';
import { analyzeHtmlStaticPreview, type HtmlStaticPreviewAnalysis } from '@shared/htmlPreview';

export type FilePreviewMode = 'preview' | 'source' | 'edit';

const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'svg']);

export function isHtmlDocExt(ext: string): boolean {
  return ext === 'html' || ext === 'htm';
}

export function isMdDocExt(ext: string): boolean {
  return ext === 'md' || ext === 'markdown';
}

export function isPreviewableDocExt(ext: string): boolean {
  return isMdDocExt(ext) || isHtmlDocExt(ext);
}

export function isImageDocExt(ext: string): boolean {
  return IMG_EXTS.has(ext);
}

/** 二进制探测：首 8KB 含 NUL 字节即判二进制（UTF-16 同样按 UTF-8 读出 NUL，宁可只读不可编辑）。 */
export function isBinaryDiskText(text: string): boolean {
  return text.slice(0, 8192).includes('\0');
}

/** 最终 fail-closed 写盘闸门：阻止只读、未加载、二进制（含磁盘暂变二进制）及任何截断正文写盘。 */
export function isFilePreviewWritable(params: {
  readOnly: boolean;
  text: string | null;
  binary: boolean;
  diskBinary: boolean;
  truncated: boolean;
}): boolean {
  if (params.readOnly || params.text === null) return false;
  if (params.binary || params.diskBinary) return false;
  if (params.truncated) return false;
  return true;
}

/** 首次挂载或切换路径时推导期望视图模式（兼容 fork 剥草稿残留的 'source'）。 */
export function resolveInitialFileMode(params: {
  ext: string;
  readOnly: boolean;
  persistedMode?: FilePreviewMode;
  persistedExplicit?: boolean;
  htmlPrefCode?: boolean;
  htmlExplicitMode?: 'preview' | 'edit';
}): FilePreviewMode {
  const {
    ext,
    readOnly,
    persistedMode,
    persistedExplicit = false,
    htmlPrefCode = false,
    htmlExplicitMode,
  } = params;
  const isCanPreview = isPreviewableDocExt(ext);
  const isHtml = isHtmlDocExt(ext);
  const fallback: FilePreviewMode = isImageDocExt(ext)
    ? 'preview'
    : isCanPreview
      ? readOnly && htmlPrefCode
        ? 'source'
        : 'preview'
      : !readOnly
        ? 'edit'
        : 'source';
  if (!persistedMode) {
    if (!readOnly && isHtml && htmlExplicitMode) return htmlExplicitMode;
    return fallback;
  }
  if (readOnly && persistedMode === 'edit') return fallback;
  if (!readOnly && isCanPreview && persistedMode === 'source') {
    return isHtml && htmlExplicitMode ? htmlExplicitMode : 'preview';
  }
  if (!readOnly && isHtml && persistedMode === 'preview' && !persistedExplicit && htmlExplicitMode) {
    return htmlExplicitMode;
  }
  return persistedMode;
}

/**
 * 文本落地后的模式收敛：
 *  1) 大文件截断降级只读源码，非截断可编辑代码收敛直编；
 *  2) 可编辑、未截断且无用户显式偏好的 HTML 若 `likelyEmptyWithoutScripts` 为真，直接进 edit（旧非显式 preview 快照不抵消新默认）。
 */
export function resolveLoadedFileMode(params: {
  nextMode: FilePreviewMode;
  truncated: boolean;
  fullLoaded: boolean;
  readOnly: boolean;
  isCanPreview: boolean;
  ext?: string;
  text?: string;
  persistedMode?: FilePreviewMode;
  persistedExplicit?: boolean;
  htmlExplicitMode?: 'preview' | 'edit';
  userChosenMode?: FilePreviewMode;
}): FilePreviewMode {
  const {
    nextMode,
    truncated,
    fullLoaded,
    readOnly,
    isCanPreview,
    ext = '',
    text,
    persistedMode,
    persistedExplicit = false,
    htmlExplicitMode,
    userChosenMode,
  } = params;
  if (truncated && !fullLoaded && (nextMode === 'edit' || userChosenMode === 'edit')) return 'source';
  if (userChosenMode && !(readOnly && userChosenMode === 'edit')) return userChosenMode;
  if (!truncated && !readOnly && !isCanPreview && nextMode === 'source') return 'edit';
  if (!truncated && !readOnly && isHtmlDocExt(ext) && text !== undefined) {
    const hasExplicitPreview =
      htmlExplicitMode === 'preview' || (persistedMode === 'preview' && persistedExplicit);
    const keptOpenEdit = persistedMode === 'edit';
    if (!hasExplicitPreview && !keptOpenEdit && analyzeHtmlStaticPreview(text).likelyEmptyWithoutScripts) {
      return 'edit';
    }
  }
  return nextMode;
}

export interface CachedFilePreviewHydrationInput {
  kind: 'text' | 'image' | 'binary';
  text?: string;
  truncated?: boolean;
  ext: string;
  full?: boolean;
  imageUrl?: string;
  gitBase?: { base: string | null; status: string } | null;
}

export interface InitialFileHydration {
  hydrated: boolean;
  fromDirtySnap: boolean;
  isImage: boolean;
  text: string | null;
  draft: string;
  truncated: boolean;
  ext: string;
  mode: FilePreviewMode;
  modeExplicit: boolean;
  binary: boolean;
  diskBinary: boolean;
  imageUrl: string | null;
  fullLoaded: boolean;
  gitBase: { base: string | null; status: string } | null;
}

/**
 * 同步推导 FilePreview 挂载/切路径首帧状态：优先用脏草稿或 Tier B LRU 缓存立即可渲染，
 * 彻底消除已打开文件之间切换的 loading 闪烁，再由后台 fsRead/gitBase 静默对账。
 */
export function resolveInitialFileHydration(params: {
  path: string;
  readOnly: boolean;
  persisted?: { mode: FilePreviewMode; modeExplicit?: boolean; draft?: string; baseline?: string; full?: boolean };
  htmlView?: { mode: 'code' | 'preview'; explicitMode?: 'preview' | 'edit' };
  htmlPrefCode?: boolean;
  cached?: CachedFilePreviewHydrationInput;
}): InitialFileHydration {
  const { path, readOnly, persisted, htmlView, htmlPrefCode, cached } = params;
  const ext = path.split(/[.]/).pop()?.toLowerCase() ?? '';
  const isCanPreview = isPreviewableDocExt(ext);
  const isHtml = isHtmlDocExt(ext);
  const resolvedHtmlPrefCode = htmlPrefCode ?? (isHtml && htmlView?.mode === 'code');
  const htmlExplicitMode = isHtml && !readOnly ? htmlView?.explicitMode : undefined;
  const persistedExplicit = !readOnly && Boolean(persisted?.modeExplicit);
  const effectiveExplicit = persistedExplicit || Boolean(htmlExplicitMode);
  const nextMode = resolveInitialFileMode({
    ext,
    readOnly,
    persistedMode: persisted?.mode,
    persistedExplicit,
    htmlPrefCode: resolvedHtmlPrefCode,
    htmlExplicitMode,
  });
  const cachedGitBase = readOnly ? null : (cached?.gitBase ?? null);

  if (isImageDocExt(ext)) {
    const imgUrl = cached?.kind === 'image' && cached.imageUrl ? cached.imageUrl : null;
    return {
      hydrated: imgUrl !== null,
      fromDirtySnap: false,
      isImage: true,
      text: null,
      draft: '',
      truncated: false,
      ext,
      mode: 'preview',
      modeExplicit: false,
      binary: false,
      diskBinary: false,
      imageUrl: imgUrl,
      fullLoaded: false,
      gitBase: null,
    };
  }

  const restoreDirty =
    !readOnly &&
    persisted?.draft !== undefined &&
    persisted.baseline !== undefined &&
    persisted.draft !== persisted.baseline;
  if (restoreDirty && persisted) {
    return {
      hydrated: true,
      fromDirtySnap: true,
      isImage: false,
      text: persisted.baseline ?? '',
      draft: persisted.draft ?? '',
      truncated: false,
      ext,
      mode: isCanPreview && persisted.mode === 'preview' ? 'preview' : 'edit',
      modeExplicit: persistedExplicit,
      binary: false,
      diskBinary: false,
      imageUrl: null,
      fullLoaded: persisted.full === true,
      gitBase: cachedGitBase,
    };
  }

  if (cached?.kind === 'binary') {
    return {
      hydrated: true,
      fromDirtySnap: false,
      isImage: false,
      text: null,
      draft: '',
      truncated: Boolean(cached.truncated),
      ext: cached.ext || ext,
      mode: 'source',
      modeExplicit: false,
      binary: true,
      diskBinary: true,
      imageUrl: null,
      fullLoaded: false,
      gitBase: null,
    };
  }

  if (
    cached?.kind === 'text' &&
    cached.text !== undefined &&
    !(persisted?.full === true && cached.truncated === true)
  ) {
    const fullLoaded = !readOnly && (persisted?.full === true || (cached.full === true && !cached.truncated));
    const truncated = Boolean(cached.truncated);
    const resolvedExt = cached.ext || ext;
    const resolvedMode = resolveLoadedFileMode({
      nextMode,
      truncated,
      fullLoaded,
      readOnly,
      isCanPreview,
      ext: resolvedExt,
      text: cached.text,
      persistedMode: persisted?.mode,
      persistedExplicit,
      htmlExplicitMode,
    });
    return {
      hydrated: true,
      fromDirtySnap: false,
      isImage: false,
      text: cached.text,
      draft: cached.text,
      truncated,
      ext: resolvedExt,
      mode: resolvedMode,
      modeExplicit: effectiveExplicit,
      binary: false,
      diskBinary: false,
      imageUrl: null,
      fullLoaded,
      gitBase: cachedGitBase,
    };
  }

  return {
    hydrated: false,
    fromDirtySnap: false,
    isImage: false,
    text: null,
    draft: '',
    truncated: false,
    ext,
    mode: nextMode,
    modeExplicit: effectiveExplicit,
    binary: false,
    diskBinary: false,
    imageUrl: null,
    fullLoaded: !readOnly && persisted?.full === true,
    gitBase: cachedGitBase,
  };
}

/** 根据磁盘读回正文构造 Tier B 缓存项。 */
export function buildDiskCacheEntry(
  f: { text: string; truncated: boolean; ext: string },
  fullLoaded: boolean,
): CachedFilePreviewHydrationInput {
  if (isBinaryDiskText(f.text)) {
    return { kind: 'binary', truncated: f.truncated, ext: f.ext };
  }
  return {
    kind: 'text',
    text: f.text,
    truncated: f.truncated,
    ext: f.ext,
    full: fullLoaded && !f.truncated,
  };
}

/** 后台静默对账命中完全等价磁盘状态时直接 no-op，避免无谓 setState 与编辑器抖动。 */
export function isRevalidatedDiskNoop(
  f: { text: string; truncated: boolean; ext: string },
  cur: {
    text: string | null;
    draft: string;
    truncated: boolean;
    ext: string;
    binary: boolean;
    diskBinary: boolean;
  },
): boolean {
  return (
    !isBinaryDiskText(f.text) &&
    !cur.binary &&
    !cur.diskBinary &&
    cur.text === f.text &&
    cur.draft === f.text &&
    cur.truncated === f.truncated &&
    cur.ext === f.ext
  );
}

/** 计算 git 基准对应的行级变更表（无有效基准时直接回落空表）。 */
export function computeLineDiffForGitBase(
  gitBase: { base: string | null; status: string } | null,
  draft: string,
): LineDiff {
  if (!gitBase || !gitBase.status || gitBase.base == null) return EMPTY_LINE_DIFF;
  return computeLineDiff(gitBase.base, draft);
}

/** 判断两次 gitBaseContent 回包是否语义等价，避免无变化重渲染。 */
export function isSameGitBase(
  prev: { base: string | null; status: string } | null,
  next: { base: string | null; status: string },
): boolean {
  return Boolean(prev && prev.base === next.base && prev.status === next.status);
}

/** 构造待写入 chatStore 的文件视图快照，并判定是否与既有快照完全等价。 */
export function buildNextFilePreviewSnap(params: {
  mode: FilePreviewMode;
  modeExplicit?: boolean;
  text: string;
  draft: string;
  full: boolean;
}): { mode: FilePreviewMode; modeExplicit?: boolean; draft?: string; baseline?: string; full?: boolean } {
  const { mode, modeExplicit = false, text, draft, full } = params;
  const explicit = modeExplicit ? { modeExplicit: true } : {};
  return draft !== text
    ? { mode, ...explicit, draft, baseline: text, ...(full ? { full: true } : {}) }
    : { mode, ...explicit, ...(full ? { full: true } : {}) };
}

export function isSameFilePreviewSnap(
  found:
    | { key: string; snap: { mode: FilePreviewMode; modeExplicit?: boolean; draft?: string; baseline?: string; full?: boolean } }
    | null
    | undefined,
  path: string,
  next: { mode: FilePreviewMode; modeExplicit?: boolean; draft?: string; baseline?: string; full?: boolean },
): boolean {
  return Boolean(
    found &&
      found.key === path &&
      found.snap.mode === next.mode &&
      Boolean(found.snap.modeExplicit) === Boolean(next.modeExplicit) &&
      found.snap.draft === next.draft &&
      found.snap.baseline === next.baseline &&
      Boolean(found.snap.full) === Boolean(next.full),
  );
}

/** 推导 HTML 顶栏脚本禁用提示图标状态。 */
export function resolveHtmlScriptHeaderFlags(
  analysis: HtmlStaticPreviewAnalysis | null,
): { htmlScriptBlocked: boolean; htmlLikelyEmpty: boolean } {
  return {
    htmlScriptBlocked: Boolean(
      analysis && (analysis.hasExternalOrModuleScript || analysis.hasExecutableScript || analysis.hasExternalResource),
    ),
    htmlLikelyEmpty: Boolean(analysis?.likelyEmptyWithoutScripts),
  };
}

export type ReloadedDiskDecision =
  | { kind: 'binary-dirty-error' }
  | { kind: 'binary-clean' }
  | { kind: 'dirty-conflict' }
  | { kind: 'dirty-same' }
  | { kind: 'apply'; downgradeToSource: boolean };

/** 外部改盘 / 窗口聚焦重读磁盘后的纯裁决：统一守住二进制 NUL、脏草稿冲突与 >2MB 截断。 */
export function classifyReloadedDiskContent(
  disk: { text: string; truncated: boolean },
  state: {
    currentText: string | null;
    currentDraft: string;
    mode: FilePreviewMode;
  },
): ReloadedDiskDecision {
  const hasDirtyDraft = state.currentText !== null && state.currentDraft !== state.currentText;
  if (isBinaryDiskText(disk.text)) {
    return hasDirtyDraft ? { kind: 'binary-dirty-error' } : { kind: 'binary-clean' };
  }
  if (hasDirtyDraft) {
    // 磁盘超过 2MB 截断读取时，disk.text 仅为前 2MB 前缀，绝不等同于完整本地基线或草稿，必判冲突。
    if (disk.truncated) return { kind: 'dirty-conflict' };
    // 磁盘内容已与当前草稿一致（如跨挂载自保存刚落盘推送 fs:file-changed）：直接收口同步，绝不误报 AI 冲突。
    if (disk.text === state.currentDraft) {
      return {
        kind: 'apply',
        downgradeToSource: false,
      };
    }
    return disk.text !== state.currentText ? { kind: 'dirty-conflict' } : { kind: 'dirty-same' };
  }
  return {
    kind: 'apply',
    downgradeToSource: disk.truncated && state.mode === 'edit',
  };
}

/**
 * 捕获阶段 Ctrl/Cmd+S 仲裁：
 *  - `'ignore'`：放行给 CodeMirror / 终端 / 覆盖层 / 主 Composer 或 ChatView 新建 Sidechat；
 *  - `'consume-only'`：焦点在预览区但文件只读或干净，仅拦截防止误建 Sidechat；
 *  - `'save'`：拦截并触发保存。
 */
export function evaluatePreviewSaveShortcut(
  e: KeyboardEvent,
  ctx: {
    isMac: boolean;
    overlayOpen: boolean;
    container: HTMLElement | null;
    readOnly: boolean;
    dirty: boolean;
  },
): 'ignore' | 'consume-only' | 'save' {
  const primaryMod = ctx.isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!primaryMod || e.shiftKey || e.altKey || e.key.toLowerCase() !== 's') return 'ignore';
  const el = e.target instanceof Element ? e.target : null;
  if (
    el?.closest('.cm-editor') ||
    el?.closest('input, textarea, [contenteditable="true"]') ||
    el?.closest('.xterm')
  ) {
    return 'ignore';
  }
  if (ctx.overlayOpen) return 'ignore';
  const inPreviewPane = Boolean(
    el?.closest('[data-workspace-pane="preview"]') || (el && ctx.container?.contains(el)),
  );
  const isFallbackTarget = !el || el === document.body || el === document.documentElement;
  if (inPreviewPane) {
    return !ctx.readOnly && ctx.dirty ? 'save' : 'consume-only';
  }
  if (isFallbackTarget && !ctx.readOnly && ctx.dirty) {
    return 'save';
  }
  return 'ignore';
}
