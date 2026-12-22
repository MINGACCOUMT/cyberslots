import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { ChevronRight } from 'lucide-react';

import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { dshPresetLabel } from '@shared/dshPresets';
import { effortLabel } from '@shared/format';
import { formatSelectedModelLabel, summarizeModelProviders } from '@shared/modelCatalog';
import { MAX_XAGENT_DISPATCH_TARGETS } from '@shared/xagentDispatch';
import { normalizeLinkedOverride } from '@shared/engineTargetDefaults';
import { engineLabel, type EngineId } from '@shared/types';
import type { useXAgentDraftController } from '@shared-ui/hooks/useXAgentDraftController';
import { useEngineCatalogLoading } from '../../hooks/useEngineCatalogLoading';
import { useEngineTargetResolver } from '../../hooks/useEngineTargetResolver';
import { usePiCatalogLazyLoad } from '../../hooks/useEngineRoleSelection';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useLang, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { BrandSpinner } from '../brand';
import { ENGINE_LABELS, EngineIcon, useEngineOrder } from '../EngineIcon';
import PopoverSurface from '../PopoverSurface';
import { Select } from '../Select';
import { Tip } from '../Tip';
import { ModelCatalogView } from './ModelPickerViews';
import { EFFORT_LABEL_KEYS } from './composerHelpers';

export interface XAgentPopoverProps {
  controller: ReturnType<typeof useXAgentDraftController>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeEngine?: EngineId;
  onActiveEngine: (engine?: EngineId) => void;
  anchorRef: RefObject<HTMLButtonElement>;
  /** @deprecated 参数区现默认直接展开，保留可选签名兼容调用方。 */
  autoExpandParams?: boolean;
}

export function XAgentPopover({
  controller,
  open,
  onOpenChange,
  activeEngine,
  onActiveEngine,
  anchorRef,
}: XAgentPopoverProps): JSX.Element {
  const t = useT();
  const lang = useLang();
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const targets = controller.spec?.targets ?? [];
  const concrete = useMemo(() => targets.filter((target) => target.engine !== undefined), [targets]);
  const activeTarget = concrete.find((target) => target.engine === activeEngine) ?? concrete[0];
  const { menuOpen, leaving } = useMenuAnimation(open);
  const dismiss = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { catalogs, resolveTarget } = useEngineTargetResolver(open);
  const { effectiveModelOptions } = catalogs;
  usePiCatalogLazyLoad(open, concrete.map((target) => target.engine));
  const [view, setView] = useState<'root' | 'models'>('root');
  const [modelQuery, setModelQuery] = useState('');
  const close = useCallback(() => {
    if (view === 'models') setView('root');
    else dismiss();
  }, [dismiss, view]);
  useEscClose(open, close);

  useEffect(() => {
    if (activeEngine && concrete.some((target) => target.engine === activeEngine)) return;
    onActiveEngine(concrete[0]?.engine);
  }, [activeEngine, concrete, onActiveEngine]);
  useEffect(() => {
    setView('root');
    setModelQuery('');
  }, [activeEngine, open]);

  const activeEngineId = activeTarget?.engine;
  const activeCatalogLoading = useEngineCatalogLoading(activeEngineId, {
    scope: 'pool',
    treatUnloadedAsLoading: true,
  });
  const dshPresets = catalogs.dshCatalog?.presets ?? [];
  const resolved = activeEngineId
    ? resolveTarget(activeEngineId, activeTarget, {
        dshPresets: engineSupportsAgentPreset(activeEngineId) ? dshPresets : undefined,
        fallbackToMaxEffort: false,
        unknownEffortPolicy: 'clear-when-no-efforts',
      })
    : undefined;
  const modelChoices = useMemo(() => {
    if (!activeEngineId) return [];
    return effectiveModelOptions(activeEngineId, {
      current: resolved?.effectiveModelId || undefined,
    });
  }, [activeEngineId, effectiveModelOptions, resolved?.effectiveModelId]);
  const modelMultiProvider = useMemo(
    () => summarizeModelProviders(modelChoices).isMultiProvider,
    [modelChoices],
  );
  const efforts = resolved?.efforts ?? [];
  const effortLabelOf = (effort: string): string =>
    EFFORT_LABEL_KEYS[effort] ? t(EFFORT_LABEL_KEYS[effort]!) : effortLabel(effort);
  const activeModelLabel = resolved?.effectiveModelId
    ? formatSelectedModelLabel(modelChoices, resolved.effectiveModelId, modelMultiProvider, resolved.effectiveModelId)
    : '';

  return (
    <PopoverSurface
      open={menuOpen}
      leaving={leaving}
      anchorRef={anchorRef}
      align="top-start"
      gap={6}
      z="z-40"
      backdropZ="z-30"
      fitViewport
      onDismiss={dismiss}
      source="composer.xagent"
    >
      <div className="flex w-[348px] max-w-[calc(100vw-24px)] max-h-[min(420px,calc(100vh-120px))] flex-col overflow-hidden rounded-[20px] border border-line/70 bg-bg-input shadow-xl">
        {view === 'models' && activeEngineId && activeTarget ? (
          <ModelCatalogView
            choices={modelChoices}
            showGroups={modelMultiProvider}
            modelQuery={modelQuery}
            activeId={resolved?.effectiveModelId ?? ''}
            loading={activeCatalogLoading}
            onBack={() => setView('root')}
            onQueryChange={setModelQuery}
            onPick={(modelId) => {
              if (modelId !== resolved?.effectiveModelId) {
                controller.updateTarget(
                  activeEngineId,
                  normalizeLinkedOverride(
                    {},
                    { modelId: modelId && modelId !== resolved?.defaultModelId ? modelId : undefined },
                    'undefined',
                  ),
                );
              }
              setView('root');
            }}
            title={ENGINE_LABELS[activeEngineId] ?? activeEngineId}
          />
        ) : (
          <>
            <div className="flex shrink-0 items-center justify-between px-3.5 pt-2.5 pb-1.5">
              <span className="text-[12px] font-semibold text-ink">{t('xagentTitle')}</span>
              {controller.active ? (
                <button type="button" onClick={controller.clear} className="text-[11px] text-ink-faint transition hover:text-ink">
                  {t('xagentClear')}
                </button>
              ) : null}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-quiet p-2 pt-0">
              <div className="grid grid-cols-3 gap-0.5 rounded-xl bg-bg-panel p-1">
                {engineOrder.map((engine) => {
                  const selected = concrete.some((target) => target.engine === engine);
                  const unavailable = availability?.[engine] === false;
                  const atLimit = !selected && concrete.length >= MAX_XAGENT_DISPATCH_TARGETS;
                  const disabled = (unavailable && !selected) || atLimit;
                  const button = (
                    <button
                      type="button"
                      disabled={disabled}
                      aria-pressed={selected}
                      onClick={() => {
                        controller.toggleEngine(engine);
                        if (!selected && !atLimit) onActiveEngine(engine);
                      }}
                      className={`flex h-8 w-full min-w-0 items-center justify-center gap-1.5 rounded-lg px-1.5 text-[12px] transition active:scale-[0.98] ${selected ? 'bg-bg font-medium text-ink shadow-sm' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'} ${disabled ? 'opacity-40 cursor-not-allowed text-ink-faint' : ''}`}
                    >
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                        <EngineIcon engine={engine} size={14} />
                      </span>
                      <span className="min-w-0 truncate">{engineLabel(engine, { short: true })}</span>
                    </button>
                  );
                  return unavailable ? <Tip key={engine} content={t('engineNotDetectedTitle')}>{button}</Tip> : <div key={engine}>{button}</div>;
                })}
              </div>
              <CollapsibleGroup expanded={concrete.length > 0}>
                <div className="mt-2.5">
                  {concrete.length > 1 && activeEngineId ? (
                    <div className="mb-2 flex items-center gap-1 overflow-x-auto no-scrollbar">
                      {concrete.map((target) => (
                        <button
                          key={target.engine}
                          type="button"
                          onClick={() => onActiveEngine(target.engine)}
                          className={`shrink-0 rounded-full px-2 py-1 text-[11px] transition ${target.engine === activeEngineId ? 'bg-accent-soft font-medium text-accent' : 'text-ink-faint hover:bg-bg-hover hover:text-ink-soft'}`}
                        >
                          {target.engine ? engineLabel(target.engine, { short: true }) : ''}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {activeEngineId && activeTarget ? (
                    <div className="overflow-hidden rounded-xl bg-bg-panel divide-y divide-line/40">
                      <button
                        type="button"
                        onClick={() => setView('models')}
                        className="flex min-h-[38px] w-full items-center justify-between gap-3 px-3 py-2 text-left text-[12px] transition hover:bg-bg-hover"
                      >
                        <span className="shrink-0 whitespace-nowrap text-ink-soft">{t('model')}</span>
                        <span className="flex min-w-0 items-center gap-1 text-ink">
                          {activeCatalogLoading && (
                            <span className="shrink-0" data-model-loading-inline="" aria-hidden="true">
                              <BrandSpinner size={11} color="var(--accent)" className="shrink-0" />
                            </span>
                          )}
                          <span className="min-w-0 truncate">{activeModelLabel || '—'}</span>
                          <ChevronRight size={13} className="shrink-0 text-ink-faint" />
                        </span>
                      </button>
                      {efforts.length > 0 ? (
                        <div className="flex min-h-[38px] items-center justify-between gap-2 px-3 py-1.5 text-[12px]">
                          <span className="shrink-0 whitespace-nowrap text-ink-soft">{t('effort')}</span>
                          <div className="flex min-w-0 flex-wrap justify-end gap-0.5">
                            {efforts.map((effort) => {
                              const active = resolved?.effectiveEffort === effort;
                              return (
                                <button
                                  key={effort}
                                  type="button"
                                  aria-pressed={active}
                                  onClick={() =>
                                    controller.updateTarget(activeEngineId, {
                                      effort: effort === resolved?.defaultEffort ? undefined : effort,
                                    })
                                  }
                                  className={`shrink-0 whitespace-nowrap rounded-lg px-2 py-1 text-[11px] transition ${active ? 'bg-bg font-medium text-ink shadow-sm' : 'text-ink-faint hover:bg-bg-hover hover:text-ink-soft'}`}
                                >
                                  {effortLabelOf(effort)}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}
                      {engineSupportsAgentPreset(activeEngineId) && dshPresets.length > 0 ? (
                        <div className="flex min-h-[38px] items-center justify-between gap-3 pl-3 pr-1.5 py-1.5 text-[12px]">
                          <span className="shrink-0 whitespace-nowrap text-ink-soft">{t('agentPreset')}</span>
                          <Select
                            value={resolved?.effectiveAgentPreset ?? ''}
                            onChange={(agentPreset) =>
                              controller.updateTarget(activeEngineId, {
                                agentPreset: agentPreset && agentPreset !== resolved?.defaultAgentPreset ? agentPreset : undefined,
                              })
                            }
                            aria-label={t('agentPreset')}
                            className="min-w-0 max-w-[200px] justify-end rounded-lg px-1.5 py-1 text-right text-[12px] text-ink transition hover:bg-bg-hover"
                          >
                            {dshPresets.map((preset) => <option key={preset.id} value={preset.id}>{dshPresetLabel(preset, lang)}</option>)}
                          </Select>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {activeCatalogLoading && (
                    <span role="status" aria-live="polite" className="sr-only">
                      {t('ocModelLoading')}
                    </span>
                  )}
                </div>
              </CollapsibleGroup>
            </div>
          </>
        )}
      </div>
    </PopoverSurface>
  );
}
