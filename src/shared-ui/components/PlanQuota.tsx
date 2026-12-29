import type { CliAccountRow } from '@shared/cliAccounts';

type Label = 'planWindow' | 'planTotal' | 'planTools' | 'planLeft' | 'planReset' | 'planOnline' | 'planIdle'
  | 'cliProfileexpired' | 'cliProfiledenied' | 'cliProfilefailed';

export function PlanQuota({ row, t }: { row: CliAccountRow; t: (key: Label) => string }) {
  if (!row.plan) return null;
  const online = row.check === 'ok';
  return (
    <div className="space-y-3 rounded-xl border border-current/10 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-sm">{row.plan.name}</strong>
        <span role="status" className={online ? 'text-emerald-600 dark:text-emerald-400' : 'opacity-80'}>
          {row.check === 'ok' ? t('planOnline') : row.check ? t(`cliProfile${row.check}`) : t('planIdle')}
        </span>
      </div>
      {row.plan.tiers.map(({ kind, remaining, reset }, i) => (
        <div key={kind + i} className="space-y-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span>{t(kind)}</span>
            <strong className="tabular-nums">{t('planLeft')} {remaining}%</strong>
          </div>
          <div role="meter" aria-label={t(kind)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}
            className="h-1.5 overflow-hidden rounded-full bg-current/10">
            <div className={remaining <= 15 ? 'h-full rounded-full bg-amber-500' : 'h-full rounded-full bg-emerald-500'}
              style={{ width: remaining + '%' }} />
          </div>
          {reset && <p className="opacity-75">{t('planReset')} · {new Date(reset).toLocaleString(undefined, {
            month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
          })}</p>}
        </div>
      ))}
    </div>
  );
}
