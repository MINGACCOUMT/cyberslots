import { fmtCtxWindow } from '@shared/format';
import {
  resolveSessionProviderDisplayParts,
  type SessionProviderScope,
} from '@shared/codexProvider';
import {
  createEngineModelGroupResolver,
  engineHasModelProvider,
  engineModelProviderPrefixFallback,
  engineUsesDshCatalog,
} from '@shared/engineModelCatalog';
import { engineUsesOmpCatalog, engineUsesOpencodeCatalog } from '@shared/engines';
import {
  formatModelHeadingWithProvider,
  resolveModelDisplayParts,
  summarizeModelProviders,
  type ModelDisplayParts,
  type ModelOption,
} from '@shared/modelCatalog';
import type {
  CodexCatalogModel,
  DshCatalog,
  EngineId,
  KimiCatalogModel,
  KimiConfigModel,
  OmpCatalog,
  OpencodeCatalog,
  PiConfigModelView,
} from '@shared/types';

export interface BuildModelChoicesInput {
  engine: EngineId | undefined;
  available: string[];
  piCatalogEngine: boolean;
  codexCatalog: CodexCatalogModel[];
  ompCatalog: OmpCatalog | null;
  opencodeCatalog: OpencodeCatalog | null;
  dshCatalog: DshCatalog | null;
  piModels: PiConfigModelView[];
  kimiCatalog?: KimiCatalogModel[];
  kimiProviders?: readonly { id: string; models: readonly KimiConfigModel[] }[] | null;
  labelFor: (slug: string) => string;
}

/** 分组解析所需的目录源（不含 `available` / `labelFor`）。 */
export type ModelGroupSource = Omit<BuildModelChoicesInput, 'available' | 'labelFor'>;

/** slug → provider 分组键 + 组头友好名（`group` 空 = 不分组）。 */
export interface ModelGroupInfo {
  group: string;
  groupLabel: string;
}

/** 薄委托 `@shared/engineModelCatalog.createEngineModelGroupResolver`（全仓唯一分组解析真源）。 */
export function createModelGroupResolver(input: ModelGroupSource): (slug: string) => ModelGroupInfo {
  return createEngineModelGroupResolver({
    engine: input.engine,
    ompCatalog: input.ompCatalog,
    opencodeCatalog: input.opencodeCatalog,
    dshCatalog: input.dshCatalog,
    piModels: input.piModels,
    kimiCatalog: input.kimiCatalog,
    kimiProviders: input.kimiProviders,
  });
}

/** 选择器仪表盘「当前模型」标题：复用共享去重口径（`resolveModelDisplayParts`）。 */
export function activeModelHeading(input: ModelGroupSource, activeId: string, label: string): string {
  if (!activeId || !label) return label;
  const { group, groupLabel } = createModelGroupResolver(input)(activeId);
  return formatModelHeadingWithProvider(label, group, groupLabel);
}

export function buildModelChoices(input: BuildModelChoicesInput): ModelOption[] {
  const {
    engine,
    available,
    piCatalogEngine,
    codexCatalog,
    ompCatalog,
    opencodeCatalog,
    dshCatalog,
    piModels,
    labelFor,
  } = input;
  const usesOmpCatalog = engineUsesOmpCatalog(engine);
  const usesOpencodeCatalog = engineUsesOpencodeCatalog(engine);
  const usesDshCatalog = engineUsesDshCatalog(engine);
  const groupOf = createModelGroupResolver(input);

  return available.map((slug) => {
    const entry = codexCatalog.find((c) => c.slug === slug);
    const oEntry = usesOmpCatalog ? ompCatalog?.models.find((c) => c.slug === slug) : undefined;
    const ocEntry = usesOpencodeCatalog ? opencodeCatalog?.models.find((c) => c.slug === slug) : undefined;
    const dEntry = usesDshCatalog ? dshCatalog?.models.find((c) => c.slug === slug) : undefined;
    const pEntry = piCatalogEngine ? piModels.find((m) => m.slug === slug) : undefined;

    const { group, groupLabel } = groupOf(slug);

    const ctxWindow =
      entry?.contextWindow ??
      oEntry?.contextWindow ??
      ocEntry?.contextWindow ??
      dEntry?.contextWindow ??
      pEntry?.contextWindow;
    const image =
      entry?.inputModalities?.includes('image') === true ||
      ocEntry?.inputModalities?.includes('image') === true;
    const metaInfo =
      ctxWindow || image
        ? { ...(ctxWindow ? { ctx: fmtCtxWindow(ctxWindow) } : {}), ...(image ? { image: true } : {}) }
        : undefined;

    return {
      value: slug,
      label: labelFor(slug),
      ...(group ? { group, groupLabel: groupLabel || group } : {}),
      ...(metaInfo ? { meta: metaInfo } : {}),
    };
  });
}

/** 会话级模型展示唯一值对象：供桌面 `useComposerBarLayout` 与 `useModelPickerState` 同源消费。 */
export interface SessionModelPresentation {
  readonly options: ModelOption[];
  readonly activeParts: ModelDisplayParts;
  readonly activeShortParts: ModelDisplayParts;
  /** 三态判据：true = 实际多 provider；false = 实际单 provider；undefined = 元数据尚未就绪。 */
  readonly multiProvider?: boolean;
  /** 喂给宽度退避求解器的 provider 文案（仅设置开启 && multiProvider === true 时非空）。 */
  readonly providerLabelForLayout: string;
}

export function resolveSessionModelPresentation(
  input: BuildModelChoicesInput & {
    activeId: string;
    shortLabelFor: (slug: string) => string;
    showModelProvider: boolean;
    /** 会话级 Provider 作用域（Codex 多 `[model_providers.*]`，与模型级 `engineHasModelProvider` 正交）。 */
    providerScope?: SessionProviderScope;
    /** 当前会话可用列表是否尚未就绪（启动期单条暂定态）。 */
    catalogPending?: boolean;
  },
): SessionModelPresentation {
  const { activeId, shortLabelFor, showModelProvider, providerScope, catalogPending = false } = input;
  const options = buildModelChoices(input);
  const groupOf = createModelGroupResolver(input);
  const activeLabel = activeId ? input.labelFor(activeId) : '';
  const activeShortLabel = activeId ? shortLabelFor(activeId) : '';

  if (providerScope?.effectiveMultiProvider) {
    const activeParts = resolveSessionProviderDisplayParts(activeLabel, providerScope);
    const activeShortParts = resolveSessionProviderDisplayParts(activeShortLabel, providerScope);
    return {
      options,
      activeParts,
      activeShortParts,
      multiProvider: true,
      providerLabelForLayout: showModelProvider ? (activeShortParts.provider ?? '') : '',
    };
  }

  let multiProvider: boolean | undefined;
  if (!engineHasModelProvider(input.engine)) {
    multiProvider = false;
  } else if (catalogPending) {
    multiProvider = undefined;
  } else {
    const summary = summarizeModelProviders(options);
    if (summary.isMultiProvider) {
      multiProvider = true;
    } else if (!engineModelProviderPrefixFallback(input.engine)) {
      const hasMissing = options.some((o) => Boolean(o.value) && !o.group);
      const hasAnyCatalog = Boolean(input.kimiCatalog?.length || input.kimiProviders?.length);
      multiProvider = hasMissing && !hasAnyCatalog ? undefined : false;
    } else {
      multiProvider = false;
    }
  }

  const activeGroup = activeId ? groupOf(activeId) : { group: '', groupLabel: '' };
  const allowPrefix = multiProvider === true;
  const activeParts = resolveModelDisplayParts(activeLabel, activeGroup.group, activeGroup.groupLabel, allowPrefix);
  const activeShortParts = resolveModelDisplayParts(
    activeShortLabel,
    activeGroup.group,
    activeGroup.groupLabel,
    allowPrefix,
  );
  const providerLabelForLayout =
    showModelProvider && allowPrefix ? (activeShortParts.provider ?? '') : '';

  return {
    options,
    activeParts,
    activeShortParts,
    multiProvider,
    providerLabelForLayout,
  };
}
