/**
 * 桌面端 ModelLoadingRow — `@shared-ui/components/ModelLoadingRow` 的 memo 适配器。
 *
 * 共享表现层持有 DOM 结构与语义属性（唯一真源）；本文件仅注入桌面端 `useT()`
 * 默认文案与 `./brand` 的 `BrandSpinner`。
 */

import { memo } from 'react';

import { ModelLoadingRow as SharedModelLoadingRow } from '@shared-ui/components/ModelLoadingRow';

import { BrandSpinner } from './brand';
import { useT } from '../i18n';

export interface ModelLoadingRowProps {
  variant?: 'list' | 'footer';
  label?: string;
  className?: string;
}

export const ModelLoadingRow = memo(function ModelLoadingRow({
  variant = 'list',
  label,
  className,
}: ModelLoadingRowProps): JSX.Element {
  const t = useT();
  return (
    <SharedModelLoadingRow
      variant={variant}
      label={label ?? t('ocModelLoading')}
      spinner={<BrandSpinner size={12} color="var(--accent)" />}
      className={className}
    />
  );
});

export default ModelLoadingRow;
