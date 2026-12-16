/**
 * RowIconSlot — 单行左侧对齐图标插槽与活动流纵轴单一真源（跨端唯一实现）。
 *
 * 14px 定宽定高 + 居中：让 13px 图标、12px/13px/14px spinner 与 3px 竖刻度
 * 在同一垂线上对齐（中心 x = 7px，搭配 `gap-2` 后正文左缘恒落 x = 22px）。
 *
 * 活动流两条高频衍生纵轴由本文件同源导出（公理 A4 / ui-guard U12'）：
 * - `ACTIVITY_RAIL_AXIS_CLASS`：`ml-[6px] border-l-2 pl-3.5`（2px 导轨中心 6+1=7px，内容左缘 6+2+14=22px）；
 * - `ACTIVITY_TEXT_AXIS_PL`：`pl-[22px]`（14px 槽 + 8px gap = 22px，无导轨次级行正文左缘）；
 * - `ACTIVITY_TEXT_AXIS_ML`：`ml-[22px]`（同 22px 纵轴，用于带外框/底衬的次级块）。
 */

import type { CSSProperties, ReactNode } from 'react';

/** 活动流展开竖导轨纵轴类名：2px 边线中心对齐 14px RowIconSlot 中心（x=7px），正文左缘落 x=22px。 */
export const ACTIVITY_RAIL_AXIS_CLASS = 'ml-[6px] border-l-2 pl-3.5';

/** 活动流次级正文左缘纵轴类名（padding）：对齐 14px RowIconSlot + 8px gap（x=22px）。 */
export const ACTIVITY_TEXT_AXIS_PL = 'pl-[22px]';

/** 活动流次级正文左缘纵轴类名（margin）：对齐 14px RowIconSlot + 8px gap（x=22px），适用于带独立底衬/边框的块。 */
export const ACTIVITY_TEXT_AXIS_ML = 'ml-[22px]';

/** 单行左侧对齐图标插槽（14px 定宽定高 + 居中对齐，让 13px 图标、12px/14px spinner 与 3px 竖刻度在同一垂线上中心对齐）。 */
export function RowIconSlot({
  children,
  className = '',
  style,
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}): JSX.Element {
  return (
    <span className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center ${className}`} style={style}>
      {children}
    </span>
  );
}
