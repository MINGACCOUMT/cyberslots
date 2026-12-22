/**
 * ModelLoadingRow — 双端模型选择器统一加载行（纯表现件，契约 455）。
 *
 * 桌面端（`src/renderer/src/components/ModelLoadingRow.tsx`）与移动端
 * （`mobile/src/components/ModelLoadingRow.tsx`）各自通过 memo 适配器注入
 * 端内 `useT()` 文案与 `BrandSpinner`。
 *
 * 纯表现纪律：禁 `useT` / store / `window` / `document` / 平台组件。
 */

import type { ReactNode } from 'react';

export type ModelLoadingRowVariant = 'list' | 'list-compact' | 'footer';

export interface ModelLoadingRowProps {
  /** 端内注入的品牌转圈指示器（本组件以 aria-hidden 包裹，避免与文案双播报）。 */
  spinner: ReactNode;
  /** 端内注入的本地化加载文案。 */
  label: string;
  /** 布局变体（正交单一枚举）：list = 桌面列表；list-compact = 移动列表；footer = 仪表盘底部提示。 */
  variant?: ModelLoadingRowVariant;
  className?: string;
}

const VARIANT_CLASSES: Record<ModelLoadingRowVariant, string> = {
  list: 'rounded-xl px-2.5 py-2 text-[12px]',
  'list-compact': 'px-2 py-2 text-[11px]',
  footer: 'px-3 py-2 text-[11px]',
};

export function ModelLoadingRow({
  spinner,
  label,
  variant = 'list',
  className = '',
}: ModelLoadingRowProps): JSX.Element {
  return (
    <div
      data-model-loading=""
      role="status"
      aria-live="polite"
      className={`flex items-center gap-2 text-ink-soft ${VARIANT_CLASSES[variant]} ${className}`.trim()}
    >
      <span className="shrink-0" aria-hidden="true">
        {spinner}
      </span>
      <span>{label}</span>
    </div>
  );
}
