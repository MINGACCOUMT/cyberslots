/**
 * WebSendConfirmDialog — 主窗全局「工程环境数据外发」脱敏确认浮层外壳（卡片实体在 WebSendConfirmCard）。
 */

import { useEscClose } from '../hooks/useEscClose';
import { useWebSendGateStore } from '../store/webSendGateStore';
import OverlaySurface from './OverlaySurface';
import { WebSendConfirmCard, type WebSendConfirmCardProps } from './WebSendConfirmCard';

export { WebSendConfirmCard, type WebSendConfirmCardProps };

export default function WebSendConfirmDialog(): JSX.Element | null {
  const pending = useWebSendGateStore((s) => s.pending);
  const answer = useWebSendGateStore((s) => s.answer);
  const close = (): void => answer(false);
  useEscClose(!!pending, close);
  if (!pending) return null;
  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      source="web.sendGate"
      className="flex items-center justify-center modal-backdrop"
      onClick={close}
    >
      <div onClick={(e) => e.stopPropagation()}>
        <WebSendConfirmCard req={pending} onAnswer={answer} />
      </div>
    </OverlaySurface>
  );
}
