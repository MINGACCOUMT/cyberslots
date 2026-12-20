/**
 * ModelPillLabel — 模型名与可选柔和 Provider 前缀的纯表现件（双端共用，契约 455）。
 *
 * 无边框幽灵态：Provider 用柔和次级墨色 + 固定上限截断，`/` 独立不随 Provider 被裁掉，
 * 模型名保持主色主角地位。显隐决策（设置开关 + 实际多 provider + 宽度退避）由调用方注入。
 */

import type { ModelDisplayParts } from '@shared/modelCatalog';

export interface ModelPillLabelProps {
  parts: ModelDisplayParts;
  /** 是否在模型名前渲染 provider 前缀（调用方已合取多 provider、开关与宽度退避）。 */
  showProvider: boolean;
  /** provider 前缀最大宽度 class（默认 max-w-[72px]）。 */
  providerMaxWidthClass?: string;
  /** 模型名文本样式 class。 */
  modelClassName?: string;
  /** provider 前缀及 `/` 分隔符文本样式 class。 */
  providerClassName?: string;
}

export function ModelPillLabel({
  parts,
  showProvider,
  providerMaxWidthClass = 'max-w-[72px]',
  modelClassName = 'font-medium text-ink',
  providerClassName = 'font-normal text-ink-faint',
}: ModelPillLabelProps): JSX.Element {
  const renderProvider = showProvider && Boolean(parts.provider);
  return (
    <span className="flex min-w-0 items-center">
      {renderProvider ? (
        <>
          <span
            data-model-pill-provider=""
            className={`min-w-0 shrink-[2] truncate ${providerMaxWidthClass} ${providerClassName}`}
          >
            {parts.provider}
          </span>
          <span className={`shrink-0 ${providerClassName}`}>/</span>
        </>
      ) : null}
      <span data-model-pill-name="" className={`min-w-0 shrink truncate ${modelClassName}`}>
        {parts.model}
      </span>
    </span>
  );
}
