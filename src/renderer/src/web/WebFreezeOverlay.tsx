/**
 * WebFreezeOverlay — 主窗网页面板被浮层临时让位时的变暗冻帧层（捕获失败/超时退回提示文案）。
 */

import { useT } from '../i18n';

export interface WebFreezeOverlayProps {
  freezeSrc: string | null;
  capturing: boolean;
  showFallbackHint: boolean;
}

export function WebFreezeOverlay({
  freezeSrc,
  capturing,
  showFallbackHint,
}: WebFreezeOverlayProps): JSX.Element | null {
  const t = useT();
  if (freezeSrc) {
    return (
      <div
        data-web-freeze-frame
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-1 right-0 overflow-hidden bg-bg-canvas select-none"
      >
        <img
          src={freezeSrc}
          alt=""
          draggable={false}
          className="h-full w-full object-cover object-left-top opacity-80 brightness-95 saturate-75 dark:opacity-60 dark:brightness-90"
        />
      </div>
    );
  }
  if (!capturing && showFallbackHint) {
    return (
      <div
        data-airspace-hidden-hint
        role="status"
        className="pointer-events-none absolute inset-0 flex select-none items-center justify-center px-6 text-center text-[12.5px] leading-5 text-ink-faint"
      >
        {t('airspaceHiddenHint')}
      </div>
    );
  }
  return null;
}
