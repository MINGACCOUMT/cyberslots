import { PlanQuota } from '@shared-ui/components/PlanQuota';
import { useCliAccounts } from '@shared-ui/hooks/useCliAccounts';
import type { CliAccountsSnapshot } from '@shared/cliAccounts';
import { client } from '../../store/remoteStore';
import { useT } from '../../i18n';

export function CliAccounts({ engine }: { engine: string }) {
  const t = useT();
  const { enabled, snapshot, busy, error, armed, run } = useCliAccounts(engine,
    req => client.call<CliAccountsSnapshot>('engine.cliAccounts', { ...req }, 30000));
  if (!enabled) return null;
  const button = 'min-h-11 px-3 text-sm rounded-xl bg-[var(--bg-active)] disabled:opacity-50';
  return (
    <section className="mt-4 space-y-3 rounded-2xl bg-[var(--bg-panel)] p-4">
      <header className="flex flex-wrap items-center gap-2">
        <strong className="flex-1">{t('cliProfileTitle')}</strong>
        <button className={button} disabled={busy} onClick={() => void run('list')}>{t(busy ? 'cliProfileBusy' : 'cliProfileRefresh')}</button>
        <button className={button} disabled={busy || !snapshot || snapshot.rows.length >= 13} onClick={() => void run('add')}>{t('cliProfileAdd')}</button>
      </header>
      <p className="text-xs leading-5 opacity-75">{t('cliProfileHelp')}</p>
      {error && <p role="alert">{t('cliProfileFailure')}</p>}
      {snapshot && snapshot.selected !== snapshot.current && <p role="status">{t('cliProfilePending')}</p>}
      {snapshot?.rows.map(row => {
        const active = row.id === snapshot.current;
        const pending = row.id === snapshot.selected;
        return (
          <article key={row.id} className="space-y-2 text-sm">
            <div className="flex items-center justify-between font-medium">
              <span>{row.id === 'default' ? t('cliProfileDefault') : t('cliProfileSlot') + ' · ' + row.id.slice(0, 6)}</span>
              {(active || pending) && <span>{t(active ? 'cliProfileCurrent' : 'cliProfileNext')}</span>}
            </div>
            <p>{t(`cliProfile${row.status}`)}</p>
            {row.providers?.map((item, index) => (
              <p key={index}>{item.name} × {item.count} {item.needsAuth && t('cliProfileNeedsAuth')}</p>
            ))}
            {row.bonus?.length ? <p>{t('cliProfileBonus')} {row.bonus.join(' · ')}</p> : null}
            <PlanQuota row={row} t={t} />
            {!row.plan && row.check && <div role="status">{t(`cliProfile${row.check}`)} {row.contact}
              {row.check === 'ok' && <p>{row.balances?.join(' · ') || t('cliProfileNoBalance')}</p>}
            </div>}
            <div className="text-xs opacity-80">{t('cliProfileCommand')}<code className="block select-text break-all py-1">{row.command}</code></div>
            <div className="flex flex-wrap gap-2">
              {row.canCheck && <button disabled={busy} className={button} onClick={() => void run('check', row.id)}>{t(row.plan ? 'planQuery' : 'cliProfileCheck')}</button>}
              {!pending && <button disabled={busy} className={button} onClick={() => void run('select', row.id)}>{t('cliProfileSwitch')}</button>}
              {!pending && !active && row.id !== 'default' && <button disabled={busy} className={button} onClick={() => void run('remove', row.id)}>{t(armed === row.id ? 'cliProfileConfirm' : 'cliProfileRemove')}</button>}
            </div>
          </article>
        );
      })}
    </section>
  );
}
