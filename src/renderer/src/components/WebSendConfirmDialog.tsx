/**
 * WebSendConfirmDialog — 主窗全局「工程环境数据外发」脱敏确认浮层外壳（卡片实体在 WebSendConfirmCard）。
 */

import { useRef } from 'react';

import { useT } from '../i18n';
import { useWebSendGateStore } from '../store/webSendGateStore';
import DialogFrame from './DialogFrame';
import { WebSendConfirmCard, type WebSendConfirmCardProps } from './WebSendConfirmCard';

export { WebSendConfirmCard, type WebSendConfirmCardProps };

export default function WebSendConfirmDialog(): JSX.Element | null {
  const t = useT();
  const pending = useWebSendGateStore((s) => s.pending);
  const answer = useWebSendGateStore((s) => s.answer);
  const close = (): void => answer(false);
  // 离场动画期间 pending 已置 null：保留最后一帧内容防止闪空。
  const lastRef = useRef(pending);
  if (pending) lastRef.current = pending;
  const req = pending ?? lastRef.current;
  if (!req) return null;
  return (
    <DialogFrame
      open={!!pending}
      onClose={close}
      closeOnBackdrop
      mode="window"
      tier="critical"
      source="web.sendGate"
      seqKey={pending?.requestId}
      focusKey={pending?.requestId}
      ariaLabel={t('webGateTitle')}
    >
      <WebSendConfirmCard req={req} onAnswer={answer} />
    </DialogFrame>
  );
}
