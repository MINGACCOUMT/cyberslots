import { useMemo } from 'react';
import { modelVisibilitySpec } from '@shared/modelCatalog';
import { hiddenModelsDeltaWrite } from '@shared/remote';
import { engineDisplayLabel, type EngineId } from '@shared/types';
import { useEngineCatalogs } from '../hooks/useEngineCatalogs';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { ModelVisibility } from './SettingsEngineCards';

export { ModelVisibility } from './SettingsEngineCards';
export type { VisibilityRow } from './SettingsEngineCards';

/** 各引擎子页唯一的模型展示管理入口；目录、字段与增量写均走共享真源。 */
export function EngineModelVisibility({ engine }: { engine: EngineId }): JSX.Element | null {
  const t = useT();
  const spec = modelVisibilitySpec(engine);
  const hiddenList = useChatStore((s) => (spec ? s.settings?.[spec.field] : undefined));
  const saveSettings = useChatStore((s) => s.saveSettings);
  const engineScope = useMemo(() => [engine] as const, [engine]);
  const { visibilityRows } = useEngineCatalogs(false, engineScope);
  const rows = useMemo(() => visibilityRows(engine), [engine, visibilityRows]);
  if (!spec || rows.length === 0) return null;

  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <ModelVisibility
        rows={rows}
        hiddenList={hiddenList}
        hint={t('mvHint')}
        groupFallbackLabel={engineDisplayLabel(engine)}
        onPersist={(delta) => void saveSettings(hiddenModelsDeltaWrite(spec.deltaField, delta))}
      />
    </div>
  );
}
