/**
 * useAttachmentDraftPipeline — 桌面草稿附件的统一输入/落盘/预览/清理管线。
 *
 * 覆盖四端消费场景：
 *  - 主 Composer（受控 useComposerDraft + 文件胶囊分离 + TREE_NODE_MIME 拖拽 + dataUrl 预览）
 *  - SideChat 分支面板（受控 useComposerDraft + imagesOnly + 剪贴板/选图）
 *  - RaceSetup 赛马配置（本地状态 + TREE_NODE_MIME 拖拽 + 卸载回收）
 *  - ScheduledView 定时任务表单（initialPaths 回填 attachmentDataUrl + onCommitPaths + 卸载回收）
 *
 * 并向下输出 `extractClipboardImageFiles` / `saveClipboardImageFiles` 原语供 `usePasteImages` 共用。
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type DragEvent,
  type SetStateAction,
} from 'react';

import {
  extractClipboardImageFiles,
  saveClipboardImageFiles,
  type ClipboardImageSaveItem,
  type SaveClipboardImageFilesOptions,
} from '../web/clipboardImageSave';
import type { DraftAttachment } from '../store/chatStore';
import { IMAGE_RE } from '../components/attachments';
import { TREE_NODE_MIME } from '../components/workspace/FileTree';
import { isSessionDragTransfer } from '../utils/sessionDrag';
import { useT } from '../i18n';

export {
  extractClipboardImageFiles,
  saveClipboardImageFiles,
  type ClipboardImageSaveItem,
  type SaveClipboardImageFilesOptions,
};

interface TreeNodePayload {
  name: string;
  path: string;
  dir?: boolean;
}

export interface NonImageFileRef {
  name: string;
  path: string;
  dir?: boolean;
}

export interface UseAttachmentDraftPipelineOptions {
  /** 受控附件状态（如 Composer / SideChatPanel 由 useComposerDraft 持有）。 */
  attachments?: DraftAttachment[];
  /** 受控状态写入器；省略时由 hook 内部维护本地状态。 */
  setAttachments?: Dispatch<SetStateAction<DraftAttachment[]>>;
  /** 非受控初始路径（如 ScheduledView task.attachments）。 */
  initialPaths?: readonly string[];
  /** 挂载时是否用 attachmentDataUrl 异步回填图片缩略图（ScheduledView）。 */
  hydrateInitialPreviews?: boolean;
  /** 用户变更附件后同步路径列表（仅非受控模式下触发，如 ScheduledView onChange）。 */
  onCommitPaths?: (paths: string[]) => void;
  /** 禁用编辑（如已归档会话）。 */
  disabled?: boolean;
  /** 仅接收图片附件（SideChatPanel）。 */
  imagesOnly?: boolean;
  /** 非图片文件分流回调（主 Composer 用于插入行内文件胶囊；省略则作为普通附件入列表）。 */
  onNonImageFiles?: (refs: NonImageFileRef[]) => void;
  /**
   * 卸载时是否销毁列表内 `preview` objectURL（默认 `true`）。
   * 若附件状态持久化在全局 store（如 `useComposerDraft`），必须传 `false`。
   */
  revokeOnUnmount?: boolean;
  /** 可选作用域键（如 sessionId），变化时作废仍在途的旧会话粘贴任务。 */
  scopeKey?: string;
  /** 粘贴图片默认显示名前缀（默认读取 i18n `pastedImage`）。 */
  pastedImageLabel?: string;
  /** 通过 TREE_NODE_MIME 拖入图片文件时是否异步补拉 attachmentDataUrl 缩略图。 */
  hydrateDroppedTreeImagePreview?: boolean;
  /** 剪贴板落盘失败回调。 */
  onFileError?: (file: File) => void;
}

export interface AttachmentDraftPipeline {
  attachments: DraftAttachment[];
  setAttachments: Dispatch<SetStateAction<DraftAttachment[]>>;
  saving: boolean;
  addFiles: (files: File[]) => void;
  onDrop: (e: DragEvent) => void;
  handleImagePaste: (items: DataTransferItemList | DataTransferItem[]) => boolean;
  onPaste: (e: Pick<ClipboardEvent, 'clipboardData' | 'preventDefault'>) => void;
  restorePaths: (paths: readonly string[]) => void;
  removeAttachment: (path: string) => void;
  clear: () => void;
}

function revokeObjectPreview(preview: string | undefined): void {
  if (preview && !preview.startsWith('data:')) URL.revokeObjectURL(preview);
}

function buildInitialAttachments(paths: readonly string[] | undefined): DraftAttachment[] {
  return (paths ?? []).map((p) => ({
    path: p,
    name: p.split(/[\\/]/).pop() ?? p,
    isImage: IMAGE_RE.test(p),
  }));
}

export function useAttachmentDraftPipeline({
  attachments: controlledAttachments,
  setAttachments: setControlledAttachments,
  initialPaths,
  hydrateInitialPreviews = false,
  onCommitPaths,
  disabled = false,
  imagesOnly = false,
  onNonImageFiles,
  revokeOnUnmount = true,
  scopeKey,
  pastedImageLabel,
  hydrateDroppedTreeImagePreview = false,
  onFileError,
}: UseAttachmentDraftPipelineOptions = {}): AttachmentDraftPipeline {
  const t = useT();
  const resolvedPasteLabel = pastedImageLabel ?? t('pastedImage');

  const [innerAttachments, setInnerAttachments] = useState<DraftAttachment[]>(() =>
    buildInitialAttachments(initialPaths),
  );
  const attachments = controlledAttachments ?? innerAttachments;

  const attachmentsRef = useRef<DraftAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const [savingCount, setSavingCount] = useState(0);
  const inFlightPreviews = useRef<Set<string>>(new Set());
  const aliveRef = useRef(true);
  const scopeTokenRef = useRef(0);
  const onCommitPathsRef = useRef(onCommitPaths);
  onCommitPathsRef.current = onCommitPaths;
  const onNonImageFilesRef = useRef(onNonImageFiles);
  onNonImageFilesRef.current = onNonImageFiles;
  const onFileErrorRef = useRef(onFileError);
  onFileErrorRef.current = onFileError;
  const revokeOnUnmountRef = useRef(revokeOnUnmount);
  revokeOnUnmountRef.current = revokeOnUnmount;

  useEffect(() => {
    scopeTokenRef.current += 1;
  }, [scopeKey]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (revokeOnUnmountRef.current) {
        for (const a of attachmentsRef.current) revokeObjectPreview(a.preview);
      }
      for (const p of inFlightPreviews.current) URL.revokeObjectURL(p);
      inFlightPreviews.current.clear();
    };
  }, []);

  const setAttachments = useCallback<Dispatch<SetStateAction<DraftAttachment[]>>>(
    (action) => {
      if (setControlledAttachments) {
        setControlledAttachments(action);
        return;
      }
      const prev = attachmentsRef.current;
      const next = typeof action === 'function' ? action(prev) : action;
      if (next === prev) return;
      attachmentsRef.current = next;
      setInnerAttachments(next);
    },
    [setControlledAttachments],
  );

  const commitAttachments = useCallback(
    (updater: (prev: DraftAttachment[]) => DraftAttachment[]): void => {
      if (setControlledAttachments) {
        setControlledAttachments((prev) => updater(prev));
        return;
      }
      const prev = attachmentsRef.current;
      const next = updater(prev);
      if (next === prev) return;
      attachmentsRef.current = next;
      setInnerAttachments(next);
      onCommitPathsRef.current?.(next.map((a) => a.path));
    },
    [setControlledAttachments],
  );

  useEffect(() => {
    if (!hydrateInitialPreviews) return;
    for (const a of attachmentsRef.current) {
      if (!a.isImage || a.preview) continue;
      window.cyberslots
        .attachmentDataUrl?.(a.path)
        .then((dataUrl) => {
          if (!aliveRef.current) return;
          setAttachments((prev) =>
            prev.map((x) => {
              if (x.path !== a.path || x.preview) return x;
              return dataUrl ? { ...x, preview: dataUrl, previewFailed: false } : { ...x, previewFailed: true };
            }),
          );
        })
        .catch(() => {
          if (!aliveRef.current) return;
          setAttachments((prev) =>
            prev.map((x) => (x.path === a.path && !x.preview ? { ...x, previewFailed: true } : x)),
          );
        });
    }
    // 仅挂载时按初始路径回填一次缩略图预览。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const appendUniqueAttachments = useCallback(
    (items: DraftAttachment[]): void => {
      if (!items.length) return;
      commitAttachments((prev) => {
        const fresh = items.filter((a) => !prev.some((p) => p.path === a.path));
        return fresh.length ? [...prev, ...fresh] : prev;
      });
    },
    [commitAttachments],
  );

  const addFiles = useCallback(
    (fileList: File[]): void => {
      if (disabled) return;
      const next: DraftAttachment[] = [];
      const refs: NonImageFileRef[] = [];
      for (const file of fileList) {
        const path = window.cyberslots.getPathForFile(file);
        if (!path) continue;
        const isImage = IMAGE_RE.test(path);
        if (isImage) {
          if (attachmentsRef.current.some((a) => a.path === path) || next.some((a) => a.path === path)) continue;
          next.push({ path, name: file.name, isImage: true, preview: URL.createObjectURL(file) });
        } else if (onNonImageFilesRef.current) {
          refs.push({ name: file.name, path });
        } else if (!imagesOnly) {
          if (attachmentsRef.current.some((a) => a.path === path) || next.some((a) => a.path === path)) continue;
          next.push({ path, name: file.name, isImage: false });
        }
      }
      if (next.length) appendUniqueAttachments(next);
      if (refs.length) onNonImageFilesRef.current?.(refs);
    },
    [disabled, imagesOnly, appendUniqueAttachments],
  );

  const onDrop = useCallback(
    (e: DragEvent): void => {
      e.preventDefault();
      if (disabled) return;
      // 对话节点拖拽（sidebar/mission-card → Composer/Card）由 SessionLink 浮层接管，不进文件附件管线。
      if (isSessionDragTransfer(e.dataTransfer)) return;
      const rawNode = e.dataTransfer.getData(TREE_NODE_MIME);
      if (rawNode) {
        try {
          const node = JSON.parse(rawNode) as TreeNodePayload;
          const isImage = !node.dir && IMAGE_RE.test(node.path);
          if (onNonImageFilesRef.current) {
            if (isImage) {
              if (!attachmentsRef.current.some((a) => a.path === node.path)) {
                appendUniqueAttachments([{ path: node.path, name: node.name, isImage: true }]);
                if (hydrateDroppedTreeImagePreview) {
                  const token = scopeTokenRef.current;
                  void window.cyberslots
                    .attachmentDataUrl?.(node.path)
                    .then((dataUrl) => {
                      if (!dataUrl || !aliveRef.current || token !== scopeTokenRef.current) return;
                      setAttachments((prev) =>
                        prev.map((a) => (a.path === node.path && !a.preview ? { ...a, preview: dataUrl } : a)),
                      );
                    })
                    .catch(() => undefined);
                }
              }
            } else {
              onNonImageFilesRef.current([{ name: node.name, path: node.path, dir: node.dir }]);
            }
          } else if (!node.dir && (!imagesOnly || isImage)) {
            appendUniqueAttachments([{ path: node.path, name: node.name, isImage }]);
          }
        } catch {
          /* 损坏的拖拽数据 → 忽略。 */
        }
        return;
      }
      const dirs = new Set(Array.from(e.dataTransfer.items ?? []).flatMap(item => {
        if (!item.webkitGetAsEntry?.()?.isDirectory) return [];
        const file = item.getAsFile();
        return file ? [window.cyberslots.getPathForFile(file)] : [];
      }));
      const files = Array.from(e.dataTransfer.files);
      if (!imagesOnly && dirs.size && onNonImageFilesRef.current) {
        const refs = files.map(file => ({ name: file.name, path: window.cyberslots.getPathForFile(file), dir: true }))
          .filter(ref => ref.path && dirs.has(ref.path));
        if (refs.length) onNonImageFilesRef.current(refs);
        addFiles(files.filter(file => !dirs.has(window.cyberslots.getPathForFile(file))));
      } else addFiles(files);
    },
    [disabled, imagesOnly, hydrateDroppedTreeImagePreview, appendUniqueAttachments, setAttachments, addFiles],
  );

  const handleImagePaste = useCallback(
    (items: DataTransferItemList | DataTransferItem[]): boolean => {
      if (disabled) return true;
      const itemArr = Array.from(items);
      const localFiles = itemArr.filter(it => it.kind === 'file').map(it => it.getAsFile())
        .filter((f): f is File => !!f && !!window.cyberslots.getPathForFile?.(f));
      if (!imagesOnly && localFiles.some(f => !f.type.startsWith('image/'))) {
        addFiles(localFiles);
        return true;
      }
      const hasImageItem = itemArr.some((it) => it.type.startsWith('image/'));
      if (!hasImageItem) return false;
      const files = extractClipboardImageFiles(itemArr);
      const token = scopeTokenRef.current;
      saveClipboardImageFiles(files, {
        isAlive: () => aliveRef.current && token === scopeTokenRef.current,
        onStart: (count) => setSavingCount((n) => n + count),
        onSettled: () => setSavingCount((n) => Math.max(0, n - 1)),
        onTrackInFlight: (preview, active) => {
          if (active) inFlightPreviews.current.add(preview);
          else inFlightPreviews.current.delete(preview);
        },
        onSaved: ({ path, preview, ext }) => {
          if (attachmentsRef.current.some((a) => a.path === path)) {
            URL.revokeObjectURL(preview);
            return;
          }
          appendUniqueAttachments([
            { path, name: `${resolvedPasteLabel}.${ext}`, isImage: true, preview },
          ]);
        },
        onFileError: (file) => onFileErrorRef.current?.(file),
      });
      return true;
    },
    [disabled, resolvedPasteLabel, appendUniqueAttachments, imagesOnly, addFiles],
  );

  const onPaste = useCallback<AttachmentDraftPipeline['onPaste']>(
    (e) => {
      if (disabled || !e.clipboardData?.items) return;
      const files = extractClipboardImageFiles(e.clipboardData.items);
      if (!files.length) return;
      e.preventDefault();
      void handleImagePaste(e.clipboardData.items);
    },
    [disabled, handleImagePaste],
  );

  const removeAttachment = useCallback(
    (path: string): void => {
      const hit = attachmentsRef.current.find((a) => a.path === path);
      revokeObjectPreview(hit?.preview);
      commitAttachments((prev) => prev.filter((a) => a.path !== path));
    },
    [commitAttachments],
  );

  const clear = useCallback((): void => {
    for (const a of attachmentsRef.current) revokeObjectPreview(a.preview);
    commitAttachments((prev) => (prev.length ? [] : prev));
  }, [commitAttachments]);

  const restorePaths = useCallback(
    (paths: readonly string[]): void => {
      for (const a of attachmentsRef.current) revokeObjectPreview(a.preview);
      const next = buildInitialAttachments(paths);
      commitAttachments(() => next);
      const token = scopeTokenRef.current;
      for (const a of next) {
        if (!a.isImage) continue;
        void window.cyberslots
          .attachmentDataUrl?.(a.path)
          .then((dataUrl) => {
            if (!dataUrl || !aliveRef.current || token !== scopeTokenRef.current) return;
            setAttachments((prev) =>
              prev.map((x) => (x.path === a.path && !x.preview ? { ...x, preview: dataUrl } : x)),
            );
          })
          .catch(() => undefined);
      }
    },
    [commitAttachments, setAttachments],
  );

  return {
    attachments,
    setAttachments,
    saving: savingCount > 0,
    addFiles,
    onDrop,
    handleImagePaste,
    onPaste,
    restorePaths,
    removeAttachment,
    clear,
  };
}
