/**
 * VoiceInputOverlay.tsx — 桌面端实时语音转写内嵌预览条。
 *
 * 遵守 UI 公理 D1/D2：位于 Composer 输入卡内部上方，采用无边框柔和底衬，
 * 避免框中套框（Box-in-Box）；展示声浪脉冲、连接/倾听流光、实时跳字与点击停止。
 */

import { useMemo } from 'react';
import { useT } from '../../i18n';
import { BrandSpinner } from '../brand';

export function DesktopVoiceWaveform({
  volume,
  active = true,
  bars = 5,
  maxHeight = 16,
  className = '',
}: {
  volume: number;
  active?: boolean;
  bars?: number;
  maxHeight?: number;
  className?: string;
}): JSX.Element {
  const baseHeights = useMemo(() => {
    if (bars === 5) return [5, 9, 14, 9, 5];
    const mid = (bars - 1) / 2;
    return Array.from({ length: bars }, (_, i) => {
      const dist = Math.abs(i - mid) / (mid || 1);
      return Math.round(maxHeight * Math.max(0.35, 1 - dist * 0.65) * 0.8);
    });
  }, [bars, maxHeight]);

  const heights = useMemo(() => {
    const vol = Math.max(0, Math.min(1, volume));
    return baseHeights.map((base) => {
      if (!active) return Math.max(3, Math.round(base * 0.4));
      return Math.max(4, Math.min(maxHeight, Math.round(base * (0.8 + vol * 1.45))));
    });
  }, [active, baseHeights, maxHeight, volume]);

  const isIdle = active && volume < 0.06;

  return (
    <div
      className={`flex items-center justify-center gap-[2.5px] ${className}`}
      style={{ height: maxHeight }}
      aria-hidden="true"
    >
      {heights.map((h, i) => (
        <div
          key={i}
          className={`w-[2.5px] rounded-full transition-all duration-100 ease-out motion-reduce:transition-none ${isIdle ? 'voice-wave-bar' : ''}`}
          style={{
            height: `${h}px`,
            background: 'linear-gradient(to top, var(--brand-mid), var(--brand-hi))',
            opacity: active ? 0.95 : 0.35,
            animationDelay: isIdle ? `${i * 120}ms` : undefined,
          }}
        />
      ))}
    </div>
  );
}

export function VoiceInputOverlay({
  active,
  ready,
  finishing = false,
  interimText,
  volume,
  onComplete,
}: {
  active: boolean;
  ready: boolean;
  finishing?: boolean;
  interimText: string;
  volume: number;
  onComplete: () => void;
}): JSX.Element | null {
  const t = useT();
  if (!active) return null;

  return (
    <div className="voice-card-enter mx-2.5 mt-2 select-none">
      <div
        role="button"
        tabIndex={0}
        aria-label={t('voiceTapToStop')}
        data-voice-overlay=""
        onClick={(e) => {
          // 仅当选区位于当前预览条内部时跳过停录，避免页面其他区域的旧选区阻断点击停止。
          if (typeof window !== 'undefined') {
            const sel = window.getSelection();
            if (
              sel &&
              !sel.isCollapsed &&
              sel.toString().trim() &&
              sel.rangeCount > 0 &&
              e.currentTarget.contains(sel.getRangeAt(0).commonAncestorContainer)
            ) {
              return;
            }
          }
          onComplete();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onComplete();
          }
        }}
        className="w-full cursor-pointer overflow-hidden rounded-xl bg-bg-panel/85 transition-colors hover:bg-bg-panel"
        style={{
          backdropFilter: 'blur(16px) saturate(140%)',
          WebkitBackdropFilter: 'blur(16px) saturate(140%)',
        }}
      >
        {interimText ? (
          <div className="scroll-quiet flex max-h-28 min-h-[34px] items-start gap-2.5 overflow-y-auto px-3 py-2">
            <DesktopVoiceWaveform volume={volume} active={ready && !finishing} bars={5} maxHeight={15} className="mt-[3px] shrink-0" />
            <div className="min-w-0 flex-1 text-ui leading-relaxed text-ink select-text">
              <span>{interimText}</span>
              <span className="voice-cursor ml-1 inline-block h-3.5 w-[2px] rounded-full bg-accent align-middle" />
            </div>
          </div>
        ) : (
          <div className="flex h-8 items-center justify-between gap-2 px-3 text-[12px]">
            <div className="flex min-w-0 items-center gap-2">
              {finishing ? (
                <>
                  <BrandSpinner size={12} color="var(--accent)" className="shrink-0" />
                  <span className="activity-text min-w-0 truncate font-medium text-ink-soft" data-text={t('voiceFinishing')}>
                    {t('voiceFinishing')}
                  </span>
                </>
              ) : ready ? (
                <>
                  <DesktopVoiceWaveform volume={volume} active bars={5} maxHeight={14} className="shrink-0" />
                  <span className="activity-text min-w-0 truncate font-medium text-ink-soft" data-text={t('voiceListening')}>
                    {t('voiceListening')}
                  </span>
                </>
              ) : (
                <>
                  <BrandSpinner size={12} color="var(--accent)" className="shrink-0" />
                  <span className="activity-text min-w-0 truncate font-medium text-ink-soft" data-text={t('voiceConnecting')}>
                    {t('voiceConnecting')}
                  </span>
                </>
              )}
            </div>
            <span className="shrink-0 whitespace-nowrap text-[11px] text-ink-faint">{t('voiceTapToStop')}</span>
          </div>
        )}
      </div>
    </div>
  );
}
