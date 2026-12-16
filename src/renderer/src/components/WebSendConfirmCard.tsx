/**
 * WebSendConfirmCard — 内置浏览器外发脱敏确认纯展示卡（主窗 OverlaySurface 与弹出窗 DockedOverlay 共用）。
 */

import { ShieldAlert } from 'lucide-react';
import type { WebSendGateKind, WebUrlOwnership } from '@shared/webBrowser';
import { useT, type MsgKey } from '../i18n';

const KIND_LABEL: Record<WebSendGateKind, MsgKey> = {
  annotations: 'webGateKindAnnotations',
  console: 'webGateKindConsole',
  network: 'webGateKindNetwork',
  storage: 'webGateKindStorage',
  errorReport: 'webGateKindErrorReport',
  extShots: 'webGateKindExtShots',
  mixed: 'webGateKindMixed',
};

export interface WebSendConfirmCardProps {
  req: {
    kind: WebSendGateKind;
    n: number;
    n2: number;
    url: string;
    ownership: Exclude<WebUrlOwnership, 'local'>;
    hits: string[];
  };
  onAnswer: (ok: boolean) => void;
  docked?: boolean;
}

export function WebSendConfirmCard({ req, onAnswer, docked = false }: WebSendConfirmCardProps): JSX.Element {
  const t = useT();
  return (
    <div
      className={`flex ${docked ? 'w-full' : 'max-h-[70vh] w-[440px]'} flex-col rounded-2xl border border-line bg-bg p-5 shadow-2xl`}
    >
      <div className="mb-3 flex items-center gap-2">
        <ShieldAlert size={17} className="shrink-0 text-warn" />
        <span className="text-sm font-semibold">{t('webGateTitle')}</span>
      </div>
      <div className="break-words [overflow-wrap:anywhere] text-ui leading-6 text-ink-soft">
        {req.kind === 'extShots'
          ? t('webGateBodyExtWindow', { url: req.url })
          : t(req.ownership === 'env' ? 'webGateBodyEnv' : 'webGateBodyExternal', { url: req.url })}
      </div>
      <div className="mt-2 rounded-lg border border-line bg-bg-input px-3 py-2 text-ui">
        {t(KIND_LABEL[req.kind], { n: req.n, m: req.n2 })}
      </div>
      {req.hits.length > 0 ? (
        <div className="mt-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2">
          <div className="text-[12px] leading-5 text-warn">{t('webGateHits')}</div>
          <div className="mt-1 flex flex-wrap gap-1">
            {req.hits.map((k) => (
              <span key={k} className="rounded bg-warn/15 px-1.5 py-0.5 font-mono text-[11px] text-warn">{k}</span>
            ))}
          </div>
        </div>
      ) : (
        <div className="mt-2 text-[11.5px] leading-5 text-ink-faint">
          {t(req.kind === 'annotations' || req.kind === 'extShots' ? 'webGateNoHitsShots' : 'webGateNoHits')}
        </div>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button onClick={() => onAnswer(false)} className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
          {t('cancel')}
        </button>
        <button
          onClick={() => onAnswer(true)}
          className="rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
        >
          {t('webGateSend')}
        </button>
      </div>
    </div>
  );
}
