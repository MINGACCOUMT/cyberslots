import { PlanQuota } from '@shared-ui/components/PlanQuota';
import { useCliAccounts } from '@shared-ui/hooks/useCliAccounts';
import { useT } from '../i18n';

export function CliAccounts({ engine }: { engine: string }) {
  const t = useT();
  const { enabled, snapshot, busy, error, armed, run } = useCliAccounts(engine, req => window.cyberslots.cliAccounts(req));
  if (!enabled) return null;
  const action = 'rounded-lg bg-bg-hover px-3 py-1.5 text-xs hover:text-accent disabled:opacity-50';
  return (
    <section className="space-y-3 rounded-xl bg-bg-panel p-4 text-ui">
      <div className="flex items-center gap-2">
        <h3 className="flex-1 font-semibold">{t('cliProfileTitle')}</h3>
        <button className={action} disabled={busy} onClick={() => void run('list')}>{t(busy ? 'cliProfileBusy' : 'cliProfileRefresh')}</button>
        <button className={action} disabled={!snapshot || busy || snapshot.rows.length >= 13} onClick={() => void run('add')}>{t('cliProfileAdd')}</button>
      </div>
      <p className="text-xs leading-5 text-ink-muted">{t('cliProfileHelp')}</p>
      {error && <p role="alert">{t('cliProfileFailure')}</p>}
      {snapshot && snapshot.current !== snapshot.selected && <p role="status">{t('cliProfilePending')}</p>}
      {snapshot?.rows.map(row => (
        <div key={row.id} className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <strong>{row.id === 'default' ? t('cliProfileDefault') : t('cliProfileSlot') + ' · ' + row.id.slice(0, 6)}</strong>
            {row.id === snapshot.current && <span className="text-accent">{t('cliProfileCurrent')}</span>}
            {row.id !== snapshot.current && row.id === snapshot.selected && <span>{t('cliProfileNext')}</span>}
            <span className="flex-1 text-xs text-ink-muted">{t(`cliProfile${row.status}`)}</span>
            {row.canCheck && <button className={action} disabled={busy} onClick={() => void run('check', row.id)}>{t(row.plan ? 'planQuery' : 'cliProfileCheck')}</button>}
            {row.id !== snapshot.selected && <button className={action} disabled={busy} onClick={() => void run('select', row.id)}>{t('cliProfileSwitch')}</button>}
            {row.id !== 'default' && row.id !== snapshot.current && row.id !== snapshot.selected && (
              <button className={action} disabled={busy} onClick={() => void run('remove', row.id)}>{t(armed === row.id ? 'cliProfileConfirm' : 'cliProfileRemove')}</button>
            )}
          </div>
          {row.providers?.map((item, index) => (
              <p key={index}>{item.name} × {item.count} {item.needsAuth && t('cliProfileNeedsAuth')}</p>
            ))}
            {row.bonus?.length ? <p>{t('cliProfileBonus')} {row.bonus.join(' · ')}</p> : null}
            <PlanQuota row={row} t={t} />
            {!row.plan && row.check && <p role="status">{t(`cliProfile${row.check}`)} {row.contact} {row.check === 'ok' && (row.balances?.join(' · ') || t('cliProfileNoBalance'))}</p>}
          <p className="text-xs text-ink-muted">{t('cliProfileCommand')} <code className="select-text break-all">{row.command}</code></p>
        </div>
      ))}
    </section>
  );
}
