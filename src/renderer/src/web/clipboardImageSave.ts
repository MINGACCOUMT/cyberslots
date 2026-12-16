/**
 * clipboardImageSave — 剪贴板/选图落盘原语（纯 web 原语，零 chatStore / FileTree 依赖）。
 *
 * 从 `useAttachmentDraftPipeline` 下沉出来，使 `usePasteImages` 及其宿主组件
 * 进入弹出窗工作台（PopupWorkbench）时维持 `popup-airspace-guard` 零污染闭环。
 */

export interface ClipboardImageSaveItem {
  path: string;
  preview: string;
  ext: string;
}

export interface SaveClipboardImageFilesOptions {
  /** 是否仍处于有效生命周期（已卸载或已切换作用域则丢弃并回收 preview）。 */
  isAlive: () => boolean;
  /** 图片落盘成功后的提交回调。 */
  onSaved: (item: ClipboardImageSaveItem) => void;
  /** 本批开始落盘的合法图片数量回调。 */
  onStart?: (count: number) => void;
  /** 单张图片 promise 结算回调（regardless of success/failure）。 */
  onSettled?: () => void;
  /** 单张落盘失败回调。 */
  onFileError?: (file: File) => void;
  /** 在途 objectURL 登记回调（true=开始落盘，false=结束落盘）。 */
  onTrackInFlight?: (preview: string, active: boolean) => void;
}

/** 从剪贴板项目列表中提取图片 File（忽略非图片条目）。 */
export function extractClipboardImageFiles(
  items: DataTransferItemList | DataTransferItem[] | null | undefined,
): File[] {
  if (!items) return [];
  const files: File[] = [];
  for (const item of Array.from(items)) {
    if (!item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

/** 将剪贴板或选图得到的一批图片 File 异步写入临时目录（attachmentSaveTemp）并管理 objectURL 预览。 */
export function saveClipboardImageFiles(
  files: File[],
  options: SaveClipboardImageFilesOptions,
): number {
  const picked = files.filter((f) => f.type.startsWith('image/'));
  if (!picked.length) return 0;
  options.onStart?.(picked.length);
  for (const file of picked) {
    const preview = URL.createObjectURL(file);
    options.onTrackInFlight?.(preview, true);
    void file
      .arrayBuffer()
      .then(async (buf) => {
        const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
        const path = await window.cyberslots.attachmentSaveTemp(new Uint8Array(buf), ext);
        options.onTrackInFlight?.(preview, false);
        if (!options.isAlive() || !path) {
          URL.revokeObjectURL(preview);
          return;
        }
        options.onSaved({ path, preview, ext });
      })
      .catch(() => {
        options.onTrackInFlight?.(preview, false);
        URL.revokeObjectURL(preview);
        options.onFileError?.(file);
      })
      .finally(() => {
        options.onSettled?.();
      });
  }
  return picked.length;
}
