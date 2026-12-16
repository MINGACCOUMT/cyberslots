/**
 * WebPasswordSaveCard — 密码保存确认气泡纯展示卡（主窗面板与弹出窗停靠槽共用，零 airspace/store 依赖）。
 */

import { KeyRound, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type MutableRefObject,
  type Ref,
} from 'react';
import type { WebPasswordSaveAsk, WebPasswordSaveDecision } from '@shared/webBrowser';

import { useT } from '../i18n';
import { IconButton } from './IconButton';
import { Tip } from './Tip';

/** 卡片挂载 / 重定位后的防误点窗口（ms，对齐 Chrome InputEventActivationProtector 口径）。 */
export const PASSWORD_SAVE_PROTECT_MS = 500;
const POS_SHIFT_REARM_PX = 4;

export interface WebPasswordSaveCardProps {
  ask: WebPasswordSaveAsk;
  onAnswer: (decision: WebPasswordSaveDecision) => void;
  boxRef?: Ref<HTMLDivElement>;
  docked?: boolean;
  /** 外部重新展开（如全局小钥匙图标还原）时变更，重新武装防误点窗口。 */
  guardKey?: number | string;
  style?: CSSProperties;
  className?: string;
}

export function WebPasswordSaveCard({
  ask,
  onAnswer,
  boxRef,
  docked = false,
  guardKey,
  style,
  className,
}: WebPasswordSaveCardProps): JSX.Element {
  const t = useT();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const guardUntilRef = useRef<number>(Date.now() + PASSWORD_SAVE_PROTECT_MS);
  const lastPosRef = useRef<{ top: number; left: number } | null>(null);

  const setMergedRef = useCallback(
    (node: HTMLDivElement | null) => {
      cardRef.current = node;
      if (typeof boxRef === 'function') boxRef(node);
      else if (boxRef) (boxRef as MutableRefObject<HTMLDivElement | null>).current = node;
    },
    [boxRef],
  );

  // 新请求、停靠/浮动切换或从收起态展开时，重置 500ms 防误点窗口（防页面下推瞬间误点「永不保存」）。
  useLayoutEffect(() => {
    guardUntilRef.current = Date.now() + PASSWORD_SAVE_PROTECT_MS;
    lastPosRef.current = null;
  }, [ask.requestId, docked, guardKey]);

  // 运行期位置跳变（如上方书签条/提示条突然展开）≥4px 时重新武装 500ms 保护窗。
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const checkPos = (): void => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      const prev = lastPosRef.current;
      if (
        prev &&
        (Math.abs(r.top - prev.top) >= POS_SHIFT_REARM_PX || Math.abs(r.left - prev.left) >= POS_SHIFT_REARM_PX)
      ) {
        guardUntilRef.current = Date.now() + PASSWORD_SAVE_PROTECT_MS;
      }
      lastPosRef.current = { top: r.top, left: r.left };
    };
    checkPos();
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(checkPos);
      ro.observe(el);
    }
    window.addEventListener('resize', checkPos);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', checkPos);
    };
  }, [ask.requestId, docked, guardKey]);

  const trigger = (decision: WebPasswordSaveDecision): void => {
    if (Date.now() < guardUntilRef.current) return;
    onAnswer(decision);
  };

  if (docked) {
    return (
      <div
        ref={setMergedRef}
        style={style}
        className={`w-full shadow-sm animate-[pop-in_.16s_ease-out] overflow-hidden rounded-xl border border-line bg-bg-panel ${className ?? ''}`}
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-2.5 py-1.5">
          <div className="flex min-w-0 flex-1 basis-[210px] items-center gap-1.5">
            <KeyRound size={14} className="shrink-0 text-accent" />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-baseline gap-1.5">
                <span className="shrink-0 text-[12.5px] font-semibold text-ink">{t('webPwSaveTitle')}</span>
                <Tip content={ask.origin} onlyOverflow side="bottom">
                  <span className="min-w-0 truncate text-[11.5px] text-ink-soft">{ask.origin}</span>
                </Tip>
              </div>
              {ask.username && (
                <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px]">
                  <span className="shrink-0 text-ink-faint">{t('webPwSaveUserLabel')}</span>
                  <Tip content={ask.username} onlyOverflow side="bottom">
                    <span
                      data-web-pw-username
                      className="min-w-0 truncate rounded bg-bg-input px-1.5 py-0.5 text-ink"
                    >
                      {ask.username}
                    </span>
                  </Tip>
                </div>
              )}
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => trigger('never')}
              className="rounded-lg px-2 py-1 text-[11.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              {t('webPwNever')}
            </button>
            <button
              type="button"
              onClick={() => trigger('save')}
              className="rounded-lg bg-accent px-3 py-1 text-[11.5px] font-medium text-white transition hover:opacity-90"
            >
              {t('webPwSave')}
            </button>
            <IconButton
              onClick={() => trigger('cancel')}
              bare
              label={t('close')}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
            >
              <X size={13} />
            </IconButton>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={setMergedRef}
      style={style}
      className={`w-[380px] max-w-[calc(100%-24px)] shadow-2xl animate-[pop-in_.16s_ease-out] overflow-hidden rounded-xl border border-line bg-bg-panel ${className ?? ''}`}
    >
      <div className="flex items-center gap-2 border-b border-line/50 px-3 py-2">
        <KeyRound size={16} className="shrink-0 text-accent" />
        <span className="min-w-0 truncate text-sm font-semibold text-ink">{t('webPwSaveTitle')}</span>
        <IconButton
          onClick={() => trigger('cancel')}
          bare
          label={t('close')}
          className="ml-auto flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          <X size={14} />
        </IconButton>
      </div>
      <div className="px-4 py-3 text-ui leading-6 text-ink-soft">
        <div className="break-words [overflow-wrap:anywhere]">{t('webPwSaveBody', { origin: ask.origin })}</div>
        {ask.username && (
          <div className="mt-1 flex min-w-0 items-center gap-1 rounded-lg border border-line bg-bg-input px-3 py-1.5 text-ink">
            <span className="shrink-0 text-ink-faint">{t('webPwSaveUserLabel')}</span>
            <span data-web-pw-username className="min-w-0 truncate">
              {ask.username}
            </span>
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line/50 px-3 py-2">
        <button
          type="button"
          onClick={() => trigger('never')}
          className="mr-auto rounded-lg px-3 py-1.5 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {t('webPwNever')}
        </button>
        <button
          type="button"
          onClick={() => trigger('save')}
          className="rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
        >
          {t('webPwSave')}
        </button>
      </div>
    </div>
  );
}
