import { describe, expect, it } from 'vitest';

import {
  COMPOSER_ACTION_IDS,
  COMPOSER_ACTION_PRIORITY,
  COMPOSER_AUTO_PLACEMENT_ACTIONS,
  COMPOSER_PLATFORM_ACTIONS,
  DESKTOP_COMPOSER_BAR_METRICS,
  DESKTOP_PREVIEW_CARD_WIDTH,
  DESKTOP_SIDECHAT_BAR_METRICS,
  MOBILE_ACTIVE_SHORTCUTS_DEFAULT,
  MOBILE_ACTIVE_SHORTCUT_ACTIONS,
  MOBILE_COMPOSER_BAR_METRICS,
  MOBILE_PREVIEW_CARD_WIDTH,
  applySwarmSlashPrefix,
  buildComposerModelProviderModePatch,
  buildComposerWysiwygDropPatch,
  buildComposerZoneTogglePatch,
  composerPlacementOptions,
  composerPreviewCardWidth,
  composerSwarmKind,
  estimateBarTextWidthPx,
  formatComposerActionEngineNote,
  getComposerDefaultPlacement,
  isComposerPermissionActive,
  isComposerPlacementAllowed,
  mergeComposerLayout,
  migrateLegacyComposerLayout,
  moveComposerActionInOrder,
  resolveComposerActionAvailability,
  resolveComposerActionEngineSupport,
  resolveComposerBarLayout,
  resolveComposerMenuActions,
  resolveComposerMobileActiveShortcuts,
  resolveComposerModelProviderMode,
  resolveComposerPlacement,
  resolveComposerShowModelProvider,
  resolveComposerShowProviderHost,
  resolveComposerWysiwygDropIndex,
  resolveComposerWysiwygZones,
  sanitizeComposerLayout,
  sanitizeComposerLayoutPatch,
  type ComposerActionId,
  type ComposerLayout,
} from './composerLayout';

const DESKTOP_SEVEN: readonly ComposerActionId[] = ['permission', 'plan', 'goal', 'swarm', 'tower', 'race', 'xagent'];

function solveDesktop(
  cardWidth: number,
  overrides: Partial<Parameters<typeof resolveComposerBarLayout>[0]> = {},
) {
  return resolveComposerBarLayout({
    platform: 'desktop',
    cardWidth,
    modelLabel: 'DeepSeek V4.1 Flash',
    effortLabel: 'Max',
    hasContextRing: true,
    ...overrides,
  });
}

function solveMobile(
  cardWidth: number,
  overrides: Partial<Parameters<typeof resolveComposerBarLayout>[0]> = {},
) {
  return resolveComposerBarLayout({
    platform: 'mobile',
    cardWidth,
    modelLabel: 'DeepSeek V4.1 Flash',
    effortLabel: 'Max',
    hasContextRing: true,
    ...overrides,
  });
}

describe('默认位置、通用优先顺序与 platform 动作面', () => {
  it('默认顺序为 照片/文件/放大/权限/计划/目标/Swarm/Tower/赛马/XAgent；mobile 按 Option B 全部收敛至 menu（expand 默认 auto）', () => {
    expect(COMPOSER_ACTION_IDS).toEqual([
      'photos',
      'files',
      'expand',
      'permission',
      'plan',
      'prompts',
      'goal',
      'swarm',
      'tower',
      'race',
      'xagent',
      'sessionLink',
    ]);
    expect(COMPOSER_PLATFORM_ACTIONS.desktop).toEqual([
      'files',
      'expand',
      'permission',
      'plan',
      'prompts',
      'goal',
      'swarm',
      'tower',
      'race',
      'xagent',
      'sessionLink',
    ]);
    expect(COMPOSER_PLATFORM_ACTIONS.mobile).toEqual([
      'photos',
      'files',
      'expand',
      'permission',
      'plan',
      'prompts',
      'goal',
      'swarm',
      'tower',
      'race',
      'xagent',
      'sessionLink',
    ]);

    for (const action of DESKTOP_SEVEN) {
      expect(getComposerDefaultPlacement('desktop', action)).toBe('inline');
    }
    expect(getComposerDefaultPlacement('desktop', 'files')).toBe('menu');
    expect(getComposerDefaultPlacement('desktop', 'prompts')).toBe('menu');
    expect(getComposerDefaultPlacement('desktop', 'sessionLink')).toBe('menu');
    expect(getComposerDefaultPlacement('desktop', 'expand')).toBe('auto');
    expect(getComposerDefaultPlacement('desktop', 'photos')).toBeNull();

    for (const action of ['photos', 'files', 'permission', 'plan', 'prompts', 'goal', 'swarm', 'tower', 'race', 'xagent', 'sessionLink'] as const) {
      expect(getComposerDefaultPlacement('mobile', action)).toBe('menu');
    }
    expect(getComposerDefaultPlacement('mobile', 'expand')).toBe('auto');

    expect(MOBILE_ACTIVE_SHORTCUTS_DEFAULT).toBe(true);
    expect(MOBILE_ACTIVE_SHORTCUT_ACTIONS).toEqual(['plan', 'goal', 'swarm', 'tower', 'race', 'xagent', 'sessionLink']);
    expect(COMPOSER_AUTO_PLACEMENT_ACTIONS).toEqual(['expand']);
    expect(COMPOSER_ACTION_PRIORITY).toEqual(COMPOSER_ACTION_IDS);
    expect(DESKTOP_PREVIEW_CARD_WIDTH).toBe(640);
    expect(MOBILE_PREVIEW_CARD_WIDTH).toBe(347);
  });

  it('availability 只表达平台与当前会话支持（含移动端 swarm），不修改 placement', () => {
    const desktop = resolveComposerActionAvailability({
      platform: 'desktop',
      supported: { plan: false, swarm: true },
    });
    expect(desktop.plan).toBe(false);
    expect(desktop.swarm).toBe(true);
    expect(desktop.photos).toBe(false);

    const mobile = resolveComposerActionAvailability({ platform: 'mobile' });
    expect(mobile.swarm).toBe(true);
    expect(mobile.photos).toBe(true);
    expect(mobile.files).toBe(true);
  });
});

describe('Swarm 混合模式与 Antigravity /swarm 前缀', () => {
  it('Kimi KAP 走 session-toggle；Antigravity 走 slash-prefix；其余与 ACP Kimi 隐藏', () => {
    expect(composerSwarmKind('kimi', { swarm: true })).toBe('session-toggle');
    expect(composerSwarmKind('kimi', { swarm: false })).toBeNull();
    expect(composerSwarmKind('kimi')).toBeNull();
    expect(composerSwarmKind('antigravity')).toBe('slash-prefix');
    expect(composerSwarmKind('antigravity', { swarm: false })).toBe('slash-prefix');
    expect(composerSwarmKind('codex')).toBeNull();
    expect(composerSwarmKind('claude')).toBeNull();
    expect(composerSwarmKind('pi')).toBeNull();
  });

  it('applySwarmSlashPrefix 幂等附带 /swarm 前缀', () => {
    expect(applySwarmSlashPrefix('refactor sidebar')).toBe('/swarm refactor sidebar');
    expect(applySwarmSlashPrefix('/swarm already set')).toBe('/swarm already set');
    expect(applySwarmSlashPrefix('/SWARM uppercase')).toBe('/SWARM uppercase');
    expect(applySwarmSlashPrefix('   ')).toBe('/swarm');
  });
});

describe('设置页短标注派生（基于共享能力矩阵）', () => {
  const labels = {
    only: (engines: string) => `仅 ${engines}`,
    unsupported: (engines: string) => `${engines} 不支持`,
    dshMode: 'DSH 随会话模式',
  };

  it('全引擎通用动作不产生多余角标', () => {
    for (const action of ['race', 'xagent', 'sessionLink', 'files', 'photos', 'expand'] as const) {
      const support = resolveComposerActionEngineSupport(action);
      expect(support.universal).toBe(true);
      expect(formatComposerActionEngineNote(support, labels)).toBeUndefined();
    }
  });

  it('受限引擎动作输出短标注（fewest list + conditional dsh note）', () => {
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('permission'), labels)).toBe(
      'Pi 不支持',
    );
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('plan'), labels)).toBe(
      'Pi 不支持 · DSH 随会话模式',
    );
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('goal'), labels)).toBe(
      'opencode / Antigravity / Pi 不支持',
    );
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('swarm'), labels)).toBe(
      'Kimi Code / Antigravity'.replace(/^/, '仅 '),
    );
    expect(formatComposerActionEngineNote(resolveComposerActionEngineSupport('tower'), labels)).toBe(
      '仅 Kimi Code',
    );
  });
});

describe('sanitize 与 merge：按设备 placements + order + v1→v2 迁移 + Option B 约束', () => {
  it('保留合法项与去重补齐 order，剔除非 expand 的 auto、移动端 inline 与平台不支持动作', () => {
    const cleaned = sanitizeComposerLayout({
      desktop: {
        placements: {
          plan: 'menu',
          files: 'auto',
          unknown: 'inline',
          photos: 'inline',
          swarm: 'inline',
        },
        order: ['goal', 'photos', 'goal', 'race'],
      },
      mobile: {
        placements: { swarm: 'inline', photos: 'inline', expand: 'menu', plan: 'auto' },
        order: ['swarm', 'voice'],
      },
      tablet: { placements: { plan: 'menu' } },
    });

    expect(cleaned).toEqual({
      desktop: {
        placements: { plan: 'menu', swarm: 'inline' },
        order: ['goal', 'race', 'files', 'expand', 'permission', 'plan', 'prompts', 'swarm', 'tower', 'xagent', 'sessionLink'],
      },
      mobile: {
        placements: { expand: 'menu' },
        order: ['swarm', 'photos', 'files', 'expand', 'permission', 'plan', 'prompts', 'goal', 'tower', 'race', 'xagent', 'sessionLink'],
      },
    });
  });

  it('非对象输入返回空档案，patch 支持 order/placements/整端 null；mobile Option B 仅允许 expand 选 auto/menu', () => {
    expect(sanitizeComposerLayout(null)).toEqual({});
    expect(sanitizeComposerLayout('desktop')).toEqual({});
    expect(sanitizeComposerLayout([{ desktop: {} }])).toEqual({});
    expect(sanitizeComposerLayout(undefined)).toEqual({});

    expect(
      sanitizeComposerLayoutPatch({
        desktop: { placements: { goal: null }, order: null },
        mobile: null,
        mobileActiveShortcuts: null,
      }),
    ).toEqual({
      desktop: { placements: { goal: null }, order: null },
      mobile: null,
      mobileActiveShortcuts: null,
    });
    expect(composerPlacementOptions('expand', 'desktop')).toEqual(['auto', 'inline', 'menu']);
    expect(composerPlacementOptions('goal', 'desktop')).toEqual(['inline', 'menu']);
    expect(composerPlacementOptions('expand', 'mobile')).toEqual(['auto', 'menu']);
    expect(composerPlacementOptions('goal', 'mobile')).toEqual(['menu']);
    expect(isComposerPlacementAllowed('mobile', 'goal', 'inline')).toBe(false);
    expect(isComposerPlacementAllowed('mobile', 'expand', 'inline')).toBe(false);
    expect(isComposerPlacementAllowed('mobile', 'expand', 'menu')).toBe(true);
  });

  it('merge 按子键增量合并且支持复位与引用隔离', () => {
    const base: ComposerLayout = {
      desktop: {
        placements: { plan: 'menu', goal: 'inline' },
        order: [...COMPOSER_PLATFORM_ACTIONS.desktop],
      },
      mobile: { placements: { expand: 'menu' } },
    };

    const merged = mergeComposerLayout(base, {
      desktop: { placements: { goal: 'menu', plan: null }, order: null },
    });
    expect(merged.desktop).toEqual({ placements: { goal: 'menu' } });
    expect(merged.mobile).toEqual({ placements: { expand: 'menu' } });

    const resetMobile = mergeComposerLayout(merged, { mobile: null });
    expect(resetMobile.mobile).toBeUndefined();
    expect(resetMobile.desktop).toEqual({ placements: { goal: 'menu' } });

    expect(moveComposerActionInOrder(['a', 'b', 'c'] as never, 2, 0)).toEqual(['c', 'a', 'b']);
  });

  it('migrateLegacyComposerLayout 无损折叠 v1 按引擎档案到 v2 按设备档案（过滤 mobile inline）', () => {
    const migrated = migrateLegacyComposerLayout({
      desktop: {
        kimi: { files: 'inline', goal: 'menu' },
        codex: { plan: 'menu' },
        bogus: { race: 'menu' },
      },
      mobile: {
        kimi: { voice: 'menu', photos: 'inline', expand: 'menu' },
      },
      mobileActiveShortcuts: false,
    });
    expect(migrated).toEqual({
      desktop: {
        placements: { files: 'inline', goal: 'menu', plan: 'menu' },
      },
      mobile: {
        placements: { expand: 'menu' },
      },
      mobileActiveShortcuts: false,
    });
  });

  it('合法但当前会话不可用的偏好不会被清洗逻辑删除', () => {
    const cleaned = sanitizeComposerLayout({
      desktop: { placements: { plan: 'menu', swarm: 'menu' } },
    });
    expect(cleaned.desktop?.placements).toEqual({ plan: 'menu', swarm: 'menu' });

    const availability = resolveComposerActionAvailability({
      platform: 'desktop',
      supported: { plan: false, swarm: false },
    });
    expect(availability.plan).toBe(false);
    expect(availability.swarm).toBe(false);
    expect(resolveComposerPlacement(cleaned, 'desktop', 'plan')).toBe('menu');

    const solved = solveDesktop(1000, { layout: cleaned, supported: { plan: false, swarm: false } });
    expect(solved.hide.plan).toBe(true);
    expect(solved.hide.swarm).toBe(true);
    expect(
      resolveComposerMenuActions({
        platform: 'desktop',
        layout: cleaned,
        supported: { plan: false, swarm: false },
      }),
    ).not.toContain('plan');
  });
});

describe('WYSIWYG 分区与拖拽重排（buildComposerWysiwygDropPatch）', () => {
  it('desktop 支持区内排序及 + 菜单 ↔ 输入框底栏跨区移位并生成最小稀疏补丁', () => {
    const defaultZones = resolveComposerWysiwygZones(undefined, 'desktop');
    expect(defaultZones).toEqual({
      menu: ['files', 'expand', 'prompts', 'sessionLink'],
      inline: ['permission', 'plan', 'goal', 'swarm', 'tower', 'race', 'xagent'],
    });

    // 把 files 从 menu 拖入 inline 的 permission 之前
    const pinFiles = buildComposerWysiwygDropPatch({
      layout: undefined,
      platform: 'desktop',
      action: 'files',
      targetZone: 'inline',
      targetIndex: 0,
    });
    expect(pinFiles).toEqual({
      desktop: {
        placements: { files: 'inline' },
        order: ['expand', 'files', 'permission', 'plan', 'prompts', 'goal', 'swarm', 'tower', 'race', 'xagent', 'sessionLink'],
      },
    });

    const afterPin = mergeComposerLayout(undefined, pinFiles!);
    expect(resolveComposerWysiwygZones(afterPin, 'desktop').inline[0]).toBe('files');

    // 把 goal 从 inline 拖回 menu 尾部，同时把 expand 拖入 inline 再拖回恢复 auto
    const unpinGoal = buildComposerWysiwygDropPatch({
      layout: afterPin,
      platform: 'desktop',
      action: 'goal',
      targetZone: 'menu',
    });
    expect(unpinGoal?.desktop?.placements).toEqual({ goal: 'menu' });

    const expandInline = buildComposerWysiwygDropPatch({
      layout: undefined,
      platform: 'desktop',
      action: 'expand',
      targetZone: 'inline',
      targetIndex: 0,
    });
    expect(expandInline?.desktop?.placements).toEqual({ expand: 'inline' });
    const expandBackToMenu = buildComposerWysiwygDropPatch({
      layout: mergeComposerLayout(undefined, expandInline!),
      platform: 'desktop',
      action: 'expand',
      targetZone: 'menu',
    });
    expect(expandBackToMenu?.desktop?.placements).toEqual({ expand: null });
  });

  it('mobile Option B 只在 + 菜单内重排，禁止落入 inline 区', () => {
    expect(resolveComposerWysiwygZones(undefined, 'mobile')).toEqual({
      menu: ['photos', 'files', 'expand', 'permission', 'plan', 'prompts', 'goal', 'swarm', 'tower', 'race', 'xagent', 'sessionLink'],
      inline: [],
    });
    expect(
      buildComposerWysiwygDropPatch({
        layout: undefined,
        platform: 'mobile',
        action: 'files',
        targetZone: 'inline',
      }),
    ).toBeNull();

    const moved = buildComposerWysiwygDropPatch({
      layout: undefined,
      platform: 'mobile',
      action: 'swarm',
      targetZone: 'menu',
      targetIndex: 1,
    });
    expect(moved).toEqual({
      mobile: {
        order: ['photos', 'swarm', 'files', 'expand', 'permission', 'plan', 'prompts', 'goal', 'tower', 'race', 'xagent', 'sessionLink'],
      },
    });
  });
});

describe('顺序驱动宽度退避、菜单排序与迟滞', () => {
  it('按用户 order 从后往前退避；排在前面的项在窄屏最后收起', () => {
    const customOrder: ComposerActionId[] = ['tower', 'swarm', 'race', 'xagent', 'sessionLink', 'files', 'expand', 'permission', 'plan', 'prompts', 'goal'];
    const layout: ComposerLayout = { desktop: { order: customOrder } };
    const narrow = solveDesktop(465, { layout });

    // tower 排在最前应保留；goal 排在最后应最先被收纳
    expect(narrow.hide.tower).toBe(false);
    expect(narrow.hide.goal).toBe(true);
    expect(narrow.orderedActions).toEqual(customOrder);

    const menu = resolveComposerMenuActions({ platform: 'desktop', layout, hide: narrow.hide });
    expect(menu.indexOf('files')).toBeLessThan(menu.indexOf('goal'));
  });

  it('默认全保留宽卡片；active pin 优先留在底栏；±6px 迟滞防抖生效', () => {
    const wide = solveDesktop(720);
    for (const id of DESKTOP_SEVEN) expect(wide.hide[id]).toBe(false);
    expect(wide.hideEffort).toBe(false);
    expect(wide.hideContextRing).toBe(false);

    const activeRes = solveDesktop(465, { active: { tower: true, swarm: true } });
    expect(activeRes.hide.tower).toBe(false);
    expect(activeRes.hide.swarm).toBe(false);

    const solve = (cardWidth: number, prev?: ReturnType<typeof solveDesktop>) =>
      solveDesktop(cardWidth, { modelLabel: 'GPT-5', effortLabel: 'High', hasContextRing: false, prev });

    let threshold = 500;
    for (let width = 400; width <= 700; width++) {
      if (!solve(width).hide.tower) {
        threshold = width;
        break;
      }
    }
    const collapsed = solve(threshold - 1);
    expect(collapsed.hide.tower).toBe(true);
    expect(solve(threshold + 4, collapsed).hide.tower).toBe(true);
    expect(solve(threshold + 6, collapsed).hide.tower).toBe(false);
  });

  it('只给 supported 分配槽位；不支持项不占位也不进菜单；metrics 可注入', () => {
    const sparse = solveDesktop(510, {
      supported: { plan: false, swarm: false, tower: false, xagent: false },
    });
    expect(sparse.hide.plan).toBe(true);
    expect(sparse.hide.swarm).toBe(true);
    expect(sparse.hide.tower).toBe(true);
    expect(
      resolveComposerMenuActions({
        platform: 'desktop',
        supported: { plan: false, swarm: false, tower: false, xagent: false },
        hide: sparse.hide,
      }),
    ).not.toContain('plan');

    expect(solveDesktop(800).hide.tower).toBe(false);
    expect(solveDesktop(800, { metrics: { baseFixedPx: 500 } }).hide.tower).toBe(true);
    expect(DESKTOP_COMPOSER_BAR_METRICS.baseFixedPx).toBe(140);
  });
});

describe('placement menu / inline / expand / mobileActiveShortcuts', () => {
  it('桌面 goal 设为 menu 后超宽也不内联，只进菜单', () => {
    const layout: ComposerLayout = { desktop: { placements: { goal: 'menu' } } };
    const res = solveDesktop(2000, { layout, active: { goal: true } });
    expect(res.hide.goal).toBe(true);
    expect(resolveComposerMenuActions({ platform: 'desktop', layout, hide: res.hide })).toContain('goal');
  });

  it('移动关闭激活快捷入口后超宽也不内联，全部从菜单可达（含 swarm）', () => {
    const res = solveMobile(2000, {
      mobileActiveShortcuts: false,
      active: { plan: true, goal: true, swarm: true, tower: true, race: true, xagent: true, sessionLink: true, permission: true },
    });
    for (const id of ['photos', 'files', 'expand', 'permission', 'plan', 'prompts', 'goal', 'swarm', 'tower', 'race', 'xagent', 'sessionLink'] as const) {
      expect(res.hide[id]).toBe(true);
    }
    const menu = resolveComposerMenuActions({ platform: 'mobile', hide: res.hide });
    expect(menu).toEqual([
      'photos',
      'files',
      'expand',
      'permission',
      'plan',
      'prompts',
      'goal',
      'swarm',
      'tower',
      'race',
      'xagent',
      'sessionLink',
    ]);
  });

  it('移动激活快捷入口覆盖全部 7 种模式（含 sessionLink）且菜单保留入口；Option B 过滤非法 inline', () => {
    const active = { plan: true, goal: true, swarm: true, tower: true, race: true, xagent: true, sessionLink: true, permission: true };
    const wide = solveMobile(2000, { active });
    for (const id of ['plan', 'goal', 'swarm', 'tower', 'race', 'xagent', 'sessionLink'] as const) {
      expect(wide.hide[id]).toBe(false);
    }
    expect(wide.hide.permission).toBe(true);

    const disabled = solveMobile(2000, { active, mobileActiveShortcuts: false });
    expect(disabled.hide.plan).toBe(true);
    expect(disabled.hide.swarm).toBe(true);

    const legacyInline: ComposerLayout = { mobile: { placements: { goal: 'inline' } }, mobileActiveShortcuts: false };
    expect(solveMobile(2000, { layout: legacyInline }).hide.goal).toBe(true);
  });

  it('expand 三态：桌面 auto/inline/menu 与移动 auto/menu', () => {
    const autoOff = solveDesktop(1000, { layout: { desktop: { placements: { expand: 'auto' } } } });
    expect(autoOff.hide.expand).toBe(true);
    expect(resolveComposerMenuActions({ platform: 'desktop', hide: autoOff.hide })).toContain('expand');

    const autoOn = solveDesktop(1000, {
      layout: { desktop: { placements: { expand: 'auto' } } },
      showCornerToggle: true,
    });
    expect(autoOn.hide.expand).toBe(false);
    expect(resolveComposerMenuActions({ platform: 'desktop', hide: autoOn.hide })).toContain('expand');

    const inlineLayout: ComposerLayout = { desktop: { placements: { expand: 'inline' } } };
    expect(solveDesktop(1000, { layout: inlineLayout }).hide.expand).toBe(false);
    expect(
      resolveComposerMenuActions({
        platform: 'desktop',
        layout: inlineLayout,
        hide: solveDesktop(1000, { layout: inlineLayout }).hide,
      }),
    ).not.toContain('expand');

    const menuLayout: ComposerLayout = { desktop: { placements: { expand: 'menu' } } };
    expect(solveDesktop(1000, { layout: menuLayout, showCornerToggle: true }).hide.expand).toBe(true);

    const mobileMenuExpand: ComposerLayout = { mobile: { placements: { expand: 'menu' } } };
    expect(solveMobile(1000, { layout: mobileMenuExpand, showCornerToggle: true }).hide.expand).toBe(true);
  });

  it('移动端 hasVoice 预留 voiceSlotPx 槽位，关闭语音输入释放底栏宽度', () => {
    const withVoice = solveMobile(320, {
      hasVoice: true,
      active: { plan: true, goal: true, swarm: true },
      metrics: { voiceSlotPx: 30, baseFixedPx: 114, itemSlotPx: 30 },
    });
    const withoutVoice = solveMobile(320, {
      hasVoice: false,
      active: { plan: true, goal: true, swarm: true },
      metrics: { voiceSlotPx: 30, baseFixedPx: 114, itemSlotPx: 30 },
    });
    const keptWith = ['plan', 'goal', 'swarm'].filter((id) => !withVoice.hide[id as ComposerActionId]).length;
    const keptWithout = ['plan', 'goal', 'swarm'].filter((id) => !withoutVoice.hide[id as ComposerActionId]).length;
    expect(keptWithout).toBeGreaterThanOrEqual(keptWith);
  });

  it('移动端 activeShortcuts 更新与复位不影响设备档案', () => {
    expect(resolveComposerMobileActiveShortcuts(undefined)).toBe(MOBILE_ACTIVE_SHORTCUTS_DEFAULT);
    const disabled = mergeComposerLayout(
      { mobile: { placements: { expand: 'menu' } } },
      { mobileActiveShortcuts: false },
    );
    expect(resolveComposerMobileActiveShortcuts(disabled)).toBe(false);
    expect(disabled.mobile?.placements?.expand).toBe('menu');
    const restored = mergeComposerLayout(disabled, { mobileActiveShortcuts: null });
    expect(resolveComposerMobileActiveShortcuts(restored)).toBe(true);
    expect(restored.mobile?.placements?.expand).toBe('menu');
  });
});

describe('estimateBarTextWidthPx & isComposerPermissionActive', () => {
  it('CJK 全角 > 常规拉丁 > 窄标点，空串为 0', () => {
    expect(estimateBarTextWidthPx('深度思考')).toBeGreaterThan(estimateBarTextWidthPx('Deep'));
    expect(estimateBarTextWidthPx('Deep')).toBeGreaterThan(estimateBarTextWidthPx(' | '));
    expect(estimateBarTextWidthPx('')).toBe(0);
  });

  it('当前权限档与全局默认一致时不激活，偏离默认或 Pi 单档时收敛', () => {
    expect(isComposerPermissionActive('antigravity', 'yolo', 'yolo')).toBe(false);
    expect(isComposerPermissionActive('antigravity', 'auto', 'yolo')).toBe(true);
    expect(isComposerPermissionActive('codex', 'auto', 'auto')).toBe(false);
    expect(isComposerPermissionActive('codex', 'yolo', 'auto')).toBe(true);
    expect(isComposerPermissionActive('pi', 'default', 'yolo')).toBe(false);
  });
});

describe('WYSIWYG helpers & mobile metrics auto-selection', () => {
  it('composerPreviewCardWidth 返回双端典型预览宽度', () => {
    expect(composerPreviewCardWidth('desktop')).toBe(DESKTOP_PREVIEW_CARD_WIDTH);
    expect(composerPreviewCardWidth('mobile')).toBe(MOBILE_PREVIEW_CARD_WIDTH);
  });

  it('resolveComposerBarLayout 在 platform="mobile" 时自动使用 MOBILE_COMPOSER_BAR_METRICS', () => {
    const input = {
      platform: 'mobile' as const,
      cardWidth: 300,
      hasVoice: true,
      hasContextRing: true,
      modelLabel: 'Claude Opus 4.6',
      effortLabel: 'High',
      active: { plan: true, goal: true, swarm: true },
    };
    const auto = resolveComposerBarLayout(input);
    const explicit = resolveComposerBarLayout({ ...input, metrics: MOBILE_COMPOSER_BAR_METRICS });
    const desktopMetrics = resolveComposerBarLayout({ ...input, metrics: DESKTOP_COMPOSER_BAR_METRICS });
    expect(auto).toEqual(explicit);
    expect(auto.hideContextRing).toBe(false);
    expect(desktopMetrics.hideContextRing).toBe(true);
    expect(auto).not.toEqual(desktopMetrics);
  });

  it('resolveComposerWysiwygDropIndex 正确换算前后拖放与自落空值', () => {
    const zoneItems: readonly ComposerActionId[] = ['permission', 'plan', 'goal', 'swarm'];
    // 自落或目标不在区内 -> null
    expect(resolveComposerWysiwygDropIndex({ zoneItems, dragging: 'plan', hoverAction: 'plan', edge: 'before' })).toBeNull();
    expect(resolveComposerWysiwygDropIndex({ zoneItems, dragging: 'plan', hoverAction: 'files', edge: 'before' })).toBeNull();
    // 向后拖（fromIdx=0 < rawInsert）：hover=goal(2), before => raw=2 -> 2-1=1; after => raw=3 -> 3-1=2
    expect(resolveComposerWysiwygDropIndex({ zoneItems, dragging: 'permission', hoverAction: 'goal', edge: 'before' })).toBe(1);
    expect(resolveComposerWysiwygDropIndex({ zoneItems, dragging: 'permission', hoverAction: 'goal', edge: 'after' })).toBe(2);
    // 向前拖（fromIdx=3 > rawInsert）：hover=plan(1), before => 1; after => 2
    expect(resolveComposerWysiwygDropIndex({ zoneItems, dragging: 'swarm', hoverAction: 'plan', edge: 'before' })).toBe(1);
    expect(resolveComposerWysiwygDropIndex({ zoneItems, dragging: 'swarm', hoverAction: 'plan', edge: 'after' })).toBe(2);
  });

  it('buildComposerWysiwygDropPatch 同区跨区元素穿插下自落原地返回 null', () => {
    const layout: ComposerLayout = {
      desktop: {
        placements: { plan: 'inline', goal: 'menu', swarm: 'menu', files: 'inline' },
        order: ['permission', 'plan', 'goal', 'swarm', 'files', 'tower', 'race', 'xagent', 'photos', 'expand'],
      },
    };
    const zones = resolveComposerWysiwygZones(layout, 'desktop');
    const filesIdx = zones.inline.indexOf('files');
    const goalIdx = zones.menu.indexOf('goal');
    expect(
      buildComposerWysiwygDropPatch({ layout, platform: 'desktop', action: 'files', targetZone: 'inline', targetIndex: filesIdx }),
    ).toBeNull();
    expect(
      buildComposerWysiwygDropPatch({ layout, platform: 'desktop', action: 'goal', targetZone: 'menu', targetIndex: goalIdx }),
    ).toBeNull();
    // 真重排：把 files 移到 inline 首位（index 0）应产生 order 补丁
    const moved = buildComposerWysiwygDropPatch({ layout, platform: 'desktop', action: 'files', targetZone: 'inline', targetIndex: 0 });
    expect(moved?.desktop?.order).toBeTruthy();
    expect(moved!.desktop!.order!.indexOf('files')).toBeLessThan(moved!.desktop!.order!.indexOf('permission'));
  });

  it('buildComposerZoneTogglePatch 精确切换 inline ↔ menu/auto 并清回默认值', () => {
    const layout: ComposerLayout = { desktop: {} };
    // goal 桌面默认 inline → 切到 menu
    expect(buildComposerZoneTogglePatch(layout, 'desktop', 'goal', 'menu')).toEqual({
      desktop: { placements: { goal: 'menu' } },
    });
    // 从 menu 切回 inline → 清为 null（回归默认）
    expect(buildComposerZoneTogglePatch({ desktop: { placements: { goal: 'menu' } } }, 'desktop', 'goal', 'inline')).toEqual({
      desktop: { placements: { goal: null } },
    });
    // expand 桌面默认 auto（落在 menu 区）→ 切 inline 设 'inline'，再切 menu 回归 null
    expect(buildComposerZoneTogglePatch(layout, 'desktop', 'expand', 'inline')).toEqual({
      desktop: { placements: { expand: 'inline' } },
    });
    expect(buildComposerZoneTogglePatch({ desktop: { placements: { expand: 'inline' } } }, 'desktop', 'expand', 'menu')).toEqual({
      desktop: { placements: { expand: null } },
    });
    // 移动端 Option B 禁止常驻 inline
    expect(buildComposerZoneTogglePatch(layout, 'mobile', 'files', 'inline')).toBeNull();
  });

  it('桌面端 hasVoice：宽屏内联、窄屏退避进 + 菜单并带 ±6px 迟滞、录音态强制保留内联', () => {
    const wide = solveDesktop(640, {
      hasVoice: true,
      modelLabel: 'Sonnet',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(wide.hideVoice).toBe(false);

    // 340px：左端模式全收起，语音退避进 + 菜单，保全上下文环与模型/思考深度
    const narrow = solveDesktop(340, {
      hasVoice: true,
      modelLabel: 'Sonnet',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(narrow.hideVoice).toBe(true);
    expect(narrow.hideContextRing).toBe(false);
    expect(narrow.hideEffort).toBe(false);

    // 迟滞：从 340px 扩到 364px（未越过 360 + 6 = 366）仍留在 + 菜单
    const withinHysteresis = solveDesktop(364, {
      hasVoice: true,
      modelLabel: 'Sonnet',
      effortLabel: 'Max',
      hasContextRing: true,
      prev: narrow,
    });
    expect(withinHysteresis.hideVoice).toBe(true);

    // 越过 366px 恢复内联
    const recovered = solveDesktop(368, {
      hasVoice: true,
      modelLabel: 'Sonnet',
      effortLabel: 'Max',
      hasContextRing: true,
      prev: narrow,
    });
    expect(recovered.hideVoice).toBe(false);

    // 长模型名下 395px 先退避语音（255 < 36+34+195），保全上下文环与完整模型胶囊
    const longModelNarrow = solveDesktop(395, {
      hasVoice: true,
      modelLabel: 'DeepSeek V4.1 Flash',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(longModelNarrow.hideVoice).toBe(true);
    expect(longModelNarrow.hideContextRing).toBe(false);
    expect(longModelNarrow.hideEffort).toBe(false);

    // 录音态即使极窄也强制保留内联停止钮
    const recording = solveDesktop(320, {
      hasVoice: true,
      voiceActive: true,
      modelLabel: 'Sonnet',
      effortLabel: 'Max',
      hasContextRing: true,
      prev: narrow,
    });
    expect(recording.hideVoice).toBe(false);

    // 关闭桌面语音时 hideVoice 恒为 true 且不占用宽度
    const disabled = solveDesktop(640, {
      hasVoice: false,
      modelLabel: 'Sonnet',
      effortLabel: 'Max',
      hasContextRing: true,
    });
    expect(disabled.hideVoice).toBe(true);
  });

  it('桌面端 hideVoice 在两个活跃左项、Low 思考深度及 prev 迟滞下对 300..700px 严格单调', () => {
    const prevBase = solveDesktop(350, {
      hasVoice: true,
      modelLabel: 'Sonnet',
      effortLabel: 'Low',
      hasContextRing: true,
      active: { plan: true, goal: true },
    });
    const prevWithSecondHidden = {
      ...prevBase,
      hide: { ...prevBase.hide, plan: false, goal: true },
    };

    for (const prev of [null, prevBase, prevWithSecondHidden]) {
      let seenVisible = false;
      for (let w = 300; w <= 700; w++) {
        const res = solveDesktop(w, {
          hasVoice: true,
          modelLabel: 'Sonnet',
          effortLabel: 'Low',
          hasContextRing: true,
          active: { plan: true, goal: true },
          prev,
        });
        if (!res.hideVoice) seenVisible = true;
        else expect(seenVisible, `width=${w} 不得在扩宽后反向隐藏语音`).toBe(false);
      }
    }

    // 单一非活跃左项 + Sonnet+Max + 上下文环 + 359px：常规未激活按钮优先于非录音语音退避，
    // 绝不抢在语音前切入造成 359→360 锯齿。
    const singleInactive = solveDesktop(359, {
      hasVoice: true,
      modelLabel: 'Sonnet',
      effortLabel: 'Max',
      hasContextRing: true,
      supported: { plan: true, permission: false, swarm: false, tower: false, race: false, xagent: false, sessionLink: false, goal: false, files: false, expand: false },
    });
    expect(singleInactive.hideVoice).toBe(true);
    expect(singleInactive.hide.plan).toBe(true);
  });
});

describe('showModelProvider 设置与两阶段单调宽度退避', () => {
  it('sanitizeComposerLayout / mergeComposerLayout 往返：patch 保留 true/false/null，落盘稀疏省略 true，无关补丁保留 false', () => {
    expect(resolveComposerShowModelProvider(undefined, 'desktop')).toBe(true);
    expect(resolveComposerShowModelProvider(undefined, 'mobile')).toBe(true);

    // forPatch=true 必须保留显式 true / false / null
    expect(sanitizeComposerLayout({ desktop: { showModelProvider: true } }, true)).toEqual({
      desktop: { showModelProvider: true },
    });
    expect(sanitizeComposerLayout({ mobile: { showModelProvider: false } }, true)).toEqual({
      mobile: { showModelProvider: false },
    });
    expect(sanitizeComposerLayout({ mobile: { showModelProvider: null } }, true)).toEqual({
      mobile: { showModelProvider: null },
    });

    // 落盘（omit forPatch）稀疏省略 true（默认开），保留 false
    expect(sanitizeComposerLayout({ desktop: { showModelProvider: true } })).toEqual({});
    expect(sanitizeComposerLayout({ desktop: { showModelProvider: false } })).toEqual({
      desktop: { showModelProvider: false },
    });

    // merge: undefined → false → 无关补丁保留 false → true 清回默认 → null 清回默认
    const off = mergeComposerLayout(undefined, { mobile: { showModelProvider: false } });
    expect(resolveComposerShowModelProvider(off, 'mobile')).toBe(false);
    expect(resolveComposerShowModelProvider(off, 'desktop')).toBe(true);

    const unrelated = mergeComposerLayout(off, { mobileActiveShortcuts: false });
    expect(resolveComposerShowModelProvider(unrelated, 'mobile')).toBe(false);

    const onAgain = mergeComposerLayout(off, { mobile: { showModelProvider: true } });
    expect(resolveComposerShowModelProvider(onAgain, 'mobile')).toBe(true);
    expect(onAgain.mobile).toBeUndefined();

    const resetNull = mergeComposerLayout(off, { mobile: { showModelProvider: null } });
    expect(resolveComposerShowModelProvider(resetNull, 'mobile')).toBe(true);
    expect(resetNull.mobile).toBeUndefined();
  });

  it('三态 modelProviderMode（multi/always/never）与正交 showProviderHost 往返且落盘稀疏', () => {
    expect(resolveComposerModelProviderMode(undefined, 'desktop')).toBe('multi');
    expect(resolveComposerShowProviderHost(undefined, 'desktop')).toBe(false);

    // always：仅落盘 showSingleProvider: true
    const always = mergeComposerLayout(undefined, buildComposerModelProviderModePatch('desktop', 'always'));
    expect(always).toEqual({ desktop: { showSingleProvider: true } });
    expect(resolveComposerModelProviderMode(always, 'desktop')).toBe('always');
    expect(resolveComposerShowModelProvider(always, 'desktop')).toBe(true);

    // always → never：仅落盘 showModelProvider: false（清除 showSingleProvider）
    const never = mergeComposerLayout(always, buildComposerModelProviderModePatch('desktop', 'never'));
    expect(never).toEqual({ desktop: { showModelProvider: false } });
    expect(resolveComposerModelProviderMode(never, 'desktop')).toBe('never');
    expect(resolveComposerShowModelProvider(never, 'desktop')).toBe(false);

    // never → multi：稀疏剥除回空对象
    const multi = mergeComposerLayout(never, buildComposerModelProviderModePatch('desktop', 'multi'));
    expect(multi).toEqual({});
    expect(resolveComposerModelProviderMode(multi, 'desktop')).toBe('multi');

    // 正交 showProviderHost：开启仅落盘 showProviderHost: true，关闭稀疏清回空，且不影响 mode
    const withHost = mergeComposerLayout(never, { desktop: { showProviderHost: true } });
    expect(withHost).toEqual({ desktop: { showModelProvider: false, showProviderHost: true } });
    expect(resolveComposerModelProviderMode(withHost, 'desktop')).toBe('never');
    expect(resolveComposerShowProviderHost(withHost, 'desktop')).toBe(true);
    expect(sanitizeComposerLayout({ desktop: { showProviderHost: false } }, true)).toEqual({
      desktop: { showProviderHost: false },
    });
    expect(sanitizeComposerLayout({ desktop: { showProviderHost: false } })).toEqual({});
    expect(migrateLegacyComposerLayout({ desktop: { showSingleProvider: true, showProviderHost: true } })).toEqual({
      desktop: { showSingleProvider: true, showProviderHost: true },
    });

    // 旧版 PWA 仅发送布尔 showModelProvider（不携带 showSingleProvider）：always → 旧 false → 旧 true 须回到默认 multi
    const mobileAlways = mergeComposerLayout(undefined, buildComposerModelProviderModePatch('mobile', 'always'));
    expect(resolveComposerModelProviderMode(mobileAlways, 'mobile')).toBe('always');
    const legacyOff = mergeComposerLayout(mobileAlways, { mobile: { showModelProvider: false } });
    expect(resolveComposerModelProviderMode(legacyOff, 'mobile')).toBe('never');
    expect(legacyOff).toEqual({ mobile: { showModelProvider: false } });
    const legacyOn = mergeComposerLayout(legacyOff, { mobile: { showModelProvider: true } });
    expect(resolveComposerModelProviderMode(legacyOn, 'mobile')).toBe('multi');
    expect(legacyOn).toEqual({});
    const legacyDirectOn = mergeComposerLayout(mobileAlways, { mobile: { showModelProvider: true } });
    expect(resolveComposerModelProviderMode(legacyDirectOn, 'mobile')).toBe('multi');
    expect(legacyDirectOn).toEqual({});
  });

  it('两阶段单调矩阵（桌面 320..680px 步长 1px）：无锯齿、非空收、语音先于 Provider、激活态优先于 Provider', () => {
    const base = {
      hasVoice: true,
      modelProviderLabel: 'Trae',
      modelLabel: 'MiniMax M4',
      effortLabel: 'Max',
      hasContextRing: true,
    };
    let prev: ReturnType<typeof solveDesktop> | null = null;
    for (let w = 320; w <= 680; w += 1) {
      const r = solveDesktop(w, base);
      // 严禁在 Provider 仍可见时把非录音语音/上下文环/思考深度折掉
      if (!r.hideModelProvider) {
        expect(r.hideVoice).toBe(false);
        expect(r.hideContextRing).toBe(false);
        expect(r.hideEffort).toBe(false);
      }
      // 单调性：宽度每增大 1px，已展示的 Provider / 语音 / 环 / 思考深度不得回退为隐藏
      if (prev) {
        if (!prev.hideModelProvider) expect(r.hideModelProvider).toBe(false);
        if (!prev.hideVoice) expect(r.hideVoice).toBe(false);
        if (!prev.hideContextRing) expect(r.hideContextRing).toBe(false);
        if (!prev.hideEffort) expect(r.hideEffort).toBe(false);
      }
      // 常规非激活按钮全收后若未保住 Provider 不得因 Pass 1 造成比 Pass 2 更少的内联项
      const pass2 = solveDesktop(w, { ...base, modelProviderLabel: '' });
      const keptCount = (res: typeof r) => Object.values(res.hide).filter((v) => !v).length;
      if (r.hideModelProvider) {
        expect(keptCount(r)).toBe(keptCount(pass2));
      }
      prev = r;
    }

    // 激活按钮在窄宽下仍高于 Provider：plan 激活时先收 Provider，保住激活钮
    const activeNarrow = solveDesktop(390, {
      ...base,
      active: { plan: true },
    });
    expect(activeNarrow.hide.plan).toBe(false);
    expect(activeNarrow.hideModelProvider).toBe(true);

    // 桌面非录音语音与 Provider 的顺序：找到恰折叠语音的最窄宽度，此时 Provider 必已隐藏
    const voiceHidden = solveDesktop(350, base);
    expect(voiceHidden.hideVoice).toBe(true);
    expect(voiceHidden.hideModelProvider).toBe(true);

    // 录音态（voiceActive）即使较窄也强留内联语音，同时收起 Provider
    const voiceActive = solveDesktop(350, { ...base, voiceActive: true });
    expect(voiceActive.hideVoice).toBe(false);
    expect(voiceActive.hideModelProvider).toBe(true);
  });

  it('±6px 迟滞与移动端 charWidthScale (11.5/13)：347/362/402px 行为稳定', () => {
    const mobileBase = {
      hasVoice: true,
      modelProviderLabel: 'Trae',
      modelLabel: 'MiniMax M4',
      effortLabel: 'Max',
      hasContextRing: true,
    };
    // 找到移动端刚能显示 provider 的精确阈值
    let threshold = -1;
    for (let w = 280; w <= 500; w += 1) {
      if (!solveMobile(w, mobileBase).hideModelProvider) {
        threshold = w;
        break;
      }
    }
    expect(threshold).toBeGreaterThan(300);
    const hiddenAt = solveMobile(threshold - 1, mobileBase);
    expect(hiddenAt.hideModelProvider).toBe(true);
    // 迟滞窗内（threshold + 4 < threshold + 6）仍维持隐藏
    expect(solveMobile(threshold + 4, { ...mobileBase, prev: hiddenAt }).hideModelProvider).toBe(true);
    // 越过迟滞窗（threshold + 6）恢复显示
    expect(solveMobile(threshold + 6, { ...mobileBase, prev: hiddenAt }).hideModelProvider).toBe(false);

    // 11.5/13 缩放比 1 更省宽：同字符串在 mobile metrics 下估算宽度 <= desktop
    expect(estimateBarTextWidthPx('MiniMax M4', MOBILE_COMPOSER_BAR_METRICS.charWidthScale)).toBeLessThanOrEqual(
      estimateBarTextWidthPx('MiniMax M4', 1),
    );
    // 347 / 362 / 402 单调推进
    const r347 = solveMobile(347, mobileBase);
    const r362 = solveMobile(362, mobileBase);
    const r402 = solveMobile(402, mobileBase);
    if (!r347.hideModelProvider) expect(r362.hideModelProvider).toBe(false);
    if (!r362.hideModelProvider) expect(r402.hideModelProvider).toBe(false);

    // 桌面含语音 + 激活态跨 359→360：严禁非录音语音反向挤掉思考深度/激活按钮或产生常规按钮锯齿
    for (const active of [{}, { plan: true }, { plan: true, goal: true }]) {
      let prevD: ReturnType<typeof solveDesktop> | null = null;
      for (let w = 320; w <= 560; w += 1) {
        const r = solveDesktop(w, {
          hasVoice: true,
          voiceActive: false,
          modelProviderLabel: 'Trae',
          modelLabel: 'Sonnet',
          effortLabel: 'Max',
          hasContextRing: false,
          active,
        });
        if (!r.hideModelProvider) {
          expect(r.hideVoice).toBe(false);
          expect(r.hideEffort).toBe(false);
        }
        if (prevD) {
          for (const k of Object.keys(r.hide) as ComposerActionId[]) {
            if (!prevD.hide[k]) expect(r.hide[k]).toBe(false);
          }
          if (!prevD.hideEffort) expect(r.hideEffort).toBe(false);
        }
        prevD = r;
      }
    }

    // DESKTOP_SIDECHAT_BAR_METRICS (voiceSlotPx=0) 即使 hasVoice=true 也不得在 350px 封死 Provider
    const side = solveDesktop(350, {
      metrics: DESKTOP_SIDECHAT_BAR_METRICS,
      hasVoice: true,
      voiceActive: false,
      modelProviderLabel: 'Trae',
      modelLabel: 'o3',
      effortLabel: '',
      hasContextRing: false,
    });
    expect(side.hideModelProvider).toBe(false);

    // migrateLegacyComposerLayout 识别 showModelProvider 为新版 v2 字段
    expect(migrateLegacyComposerLayout({ desktop: { showModelProvider: false } })).toEqual({
      desktop: { showModelProvider: false },
    });
  });

  it('宽 Provider（OpenRouter / DeepSeek）：Pass 2 隐藏 Provider 时不得再预留其宽度，且非录音语音隐藏时零未激活钮反转', () => {
    for (const provider of ['OpenRouter', 'DeepSeek']) {
      for (const [modelLabel, effortLabel] of [
        ['DeepSeek V4.1 Flash', 'Max'],
        ['Sonnet', 'Max'],
        ['o3', ''],
      ] as const) {
        for (const hasContextRing of [false, true]) {
          for (const hasVoice of [false, true]) {
            for (const voiceActive of hasVoice ? [false, true] : [false]) {
              for (let w = 300; w <= 680; w += 1) {
                const withProv = solveDesktop(w, {
                  modelProviderLabel: provider,
                  modelLabel,
                  effortLabel,
                  hasContextRing,
                  hasVoice,
                  voiceActive,
                });
                if (withProv.hideModelProvider) {
                  const noProv = solveDesktop(w, {
                    modelProviderLabel: '',
                    modelLabel,
                    effortLabel,
                    hasContextRing,
                    hasVoice,
                    voiceActive,
                  });
                  expect(withProv.hide, `${provider}/${modelLabel}/ring=${hasContextRing}/voice=${hasVoice}/w=${w}`).toEqual(
                    noProv.hide,
                  );
                  expect(withProv.hideContextRing).toBe(noProv.hideContextRing);
                  expect(withProv.hideEffort).toBe(noProv.hideEffort);
                  expect(withProv.hideVoice).toBe(noProv.hideVoice);
                }
                if (hasVoice && !voiceActive && withProv.hideVoice) {
                  const anyInactive = Object.values(withProv.hide).some((v) => !v);
                  expect(anyInactive, `voice hidden yet inactive kept at w=${w}`).toBe(false);
                }
              }
            }
          }
        }
      }
    }

    // 未激活按钮不得顶掉思考深度（effortNotByRing = 0）
    let prevEffortVisible = false;
    for (let w = 285; w <= 680; w += 1) {
      const r = solveDesktop(w, {
        modelLabel: 'Claude Opus 4.6 Extended',
        effortLabel: 'Follow default',
        hasContextRing: false,
        hasVoice: false,
      });
      if (!r.hideEffort) prevEffortVisible = true;
      else expect(prevEffortVisible, `effort regressed at w=${w}`).toBe(false);
    }

    // 非录音语音不得在 GPT-5 + 上下文环 + 3 激活钮下挤掉更高优先级的上下文环（ringReg = 0）
    let prevRingVisible = false;
    let prevRingSeq: ReturnType<typeof solveDesktop> | null = null;
    for (let w = 320; w <= 680; w += 1) {
      const r = solveDesktop(w, {
        modelLabel: 'GPT-5',
        effortLabel: '',
        hasContextRing: true,
        hasVoice: true,
        voiceActive: false,
        active: { plan: true, goal: true, swarm: true },
        prev: prevRingSeq,
      });
      if (!r.hideContextRing) prevRingVisible = true;
      else expect(prevRingVisible, `context ring regressed at w=${w}`).toBe(false);
      prevRingSeq = r;
    }
  });
});
