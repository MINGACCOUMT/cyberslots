import { AlertTriangle } from 'lucide-react';
import type { SessionProviderChoice, SessionProviderScope } from '@shared/codexProvider';
import { CODEX_OFFICIAL_HOSTS, extractEndpointHost, sanitizePublicEndpointUrl } from '@shared/modelCatalog';
import { useT } from '../../i18n';
import { BrandSpinner } from '../brand';
import { Tip } from '../Tip';

function choiceStatusClass(choice: SessionProviderChoice): string {
  if (choice.invalidReason) return 'bg-err';
  if (choice.authUnknown) return 'bg-ink-faint/50';
  if (!choice.ready) return 'bg-warn';
  return 'bg-ok';
}

export function CodexProviderSwitcher({
  scope,
  browsingProviderId,
  showProviderHost = false,
  loading,
  switching,
  onSelectProvider,
}: {
  scope: SessionProviderScope;
  browsingProviderId: string;
  showProviderHost?: boolean;
  loading?: boolean;
  switching?: boolean;
  onSelectProvider: (providerId: string) => void;
}): JSX.Element {
  const t = useT();
  const browsingChoice = scope.providers.find((p) => p.id === browsingProviderId);
  const browsingHost = extractEndpointHost(browsingChoice?.baseUrl, {
    excludeOfficialHosts: CODEX_OFFICIAL_HOSTS,
  });

  return (
    <div className="shrink-0 space-y-1.5 px-2.5 pb-1.5 pt-1.5" data-codex-provider-switcher="">
      <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label={t('codexProviderLabel')}>
        {scope.providers.map((p) => {
          const active = p.id === browsingProviderId;
          const isCurrent = p.id === scope.current;
          const statusTip = p.invalidReason
            ? p.invalidReason
            : p.authUnknown
              ? t('onboardingEngineChecking')
              : p.unavailableReason === 'provider-not-found'
                ? t('codexProviderUnavailableMissing')
                : !p.ready
                  ? t('codexProviderUnavailableAuth')
                  : undefined;
          const tipOrigin = extractEndpointHost(p.baseUrl, { excludeOfficialHosts: CODEX_OFFICIAL_HOSTS })
            ? sanitizePublicEndpointUrl(p.baseUrl)
            : '';
          const tip =
            statusTip && tipOrigin ? (
              <span className="block">
                <span>{statusTip}</span>
                <span className="mt-0.5 block font-mono text-[10.5px] opacity-75">{tipOrigin}</span>
              </span>
            ) : (
              statusTip || tipOrigin || undefined
            );
          const pill = (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-current={isCurrent ? 'true' : undefined}
              data-codex-provider-tab={p.id}
              disabled={switching}
              onClick={() => onSelectProvider(p.id)}
              className={`flex h-6 max-w-[140px] cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[11.5px] transition disabled:cursor-default disabled:opacity-50 ${
                active
                  ? 'bg-accent/15 font-semibold text-accent'
                  : 'bg-bg-hover/55 font-medium text-ink-soft hover:bg-bg-hover hover:text-ink'
              }`}
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${choiceStatusClass(p)}`} aria-hidden="true" />
              <span className="min-w-0 truncate">{p.label}</span>
              {isCurrent && (
                <span className="shrink-0 text-[9.5px] opacity-70" aria-hidden="true">●</span>
              )}
            </button>
          );
          return tip ? (
            <Tip key={p.id} content={tip}>
              {pill}
            </Tip>
          ) : (
            pill
          );
        })}
        {loading && <BrandSpinner size={11} color="var(--accent)" />}
      </div>

      {showProviderHost && browsingHost && (
        <div
          data-codex-provider-host=""
          className="truncate px-0.5 font-mono text-[10.5px] text-ink-faint/85"
        >
          {browsingHost}
        </div>
      )}

      {scope.configIssue && (
        <div className="flex items-start gap-1.5 rounded-lg bg-warn/10 px-2 py-1 text-[10.5px] leading-4 text-warn">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">
            {t('codexProviderConfigIssueHint', { issue: scope.configIssue })}
          </span>
        </div>
      )}

      {browsingChoice && ((!browsingChoice.ready && !browsingChoice.authUnknown) || browsingChoice.invalidReason) && (
        <div className="rounded-lg bg-err/10 px-2 py-1 text-[10.5px] leading-4 text-err">
          {browsingChoice.invalidReason
            ? browsingChoice.invalidReason
            : browsingChoice.unavailableReason === 'provider-not-found'
              ? t('codexProviderUnavailableMissing')
              : t('codexProviderUnavailableAuth')}
        </div>
      )}
    </div>
  );
}
