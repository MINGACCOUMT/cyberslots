/**
 * DesktopVoiceControls.tsx — 桌面输入框底栏内联麦克风 / 停止按钮。
 *
 * 宽屏时位于发送钮左侧；窄宽退避后由 `ComposerBars` 的 `+` 菜单承接。
 * 录音或收尾冲刷期间强制保留内联停止钮并挂载双层雷达波纹。
 */

import { Mic, Square } from 'lucide-react';
import { useT } from '../../i18n';
import { Tip } from '../Tip';

export function DesktopVoiceButton({
  active,
  disabled = false,
  onToggle,
}: {
  active: boolean;
  disabled?: boolean;
  onToggle: () => void;
}): JSX.Element {
  const t = useT();
  const label = active ? t('voiceTapToStop') : t('sttTitle');

  return (
    <Tip content={label}>
      <button
        type="button"
        onClick={onToggle}
        disabled={disabled}
        aria-label={label}
        aria-pressed={active}
        data-voice-mic-btn={active ? 'active' : 'idle'}
        className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 ${
          active
            ? 'voice-recording-active bg-err text-white'
            : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
        }`}
      >
        <span className="relative z-[1] flex items-center justify-center">
          {active ? <Square size={10} fill="currentColor" /> : <Mic size={14} />}
        </span>
      </button>
    </Tip>
  );
}
