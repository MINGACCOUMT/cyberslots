import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { SettledTools } from '../toolCard';
import { OmpCompactCards } from './compactCard';
import { OmpRuntimeSync } from './ompRuntimeSync';

function setup(
  opts: {
    initialPlanModeEnabled?: boolean | 'missing';
    nextPlanMode?: boolean | 'reject' | 'missing';
    goal?: Record<string, unknown>;
  } = {},
) {
  const events: EngineEvent[] = [];
  const settled = new SettledTools();
  const kernel = new TurnLifecycleKernel({
    sessionId: 'rs-test',
    engine: 'omp',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/project', settled },
  });
  let planModeEnabled: boolean | undefined =
    opts.initialPlanModeEnabled === 'missing' ? undefined : (opts.initialPlanModeEnabled ?? false);
  const requestMock = vi.fn().mockImplementation(async (cmd: { type: string; message?: string; op?: string }) => {
    if (cmd.type === 'get_state') {
      return {
        success: true,
        data: {
          sessionFile: '/tmp/sess.jsonl',
          model: { provider: 'openai', id: 'gpt-5', contextWindow: 128000, thinking: { efforts: ['low', 'high'] } },
          todoPhases: [{ name: 'Phase 1', tasks: [{ content: 'Do task', status: 'in_progress' }] }],
          ...(opts.goal ? { goal: { enabled: true, mode: 'active', goal: opts.goal } } : {}),
          ...(planModeEnabled !== undefined ? { planModeEnabled } : {}),
        },
      };
    }
    if (cmd.type === 'prompt' && (cmd.message === '/plan on' || cmd.message === '/plan off')) {
      if (opts.nextPlanMode === 'reject') {
        sync.onCommandOutput({ type: 'command_output', text: 'Exit goal mode first.' });
        return { success: true, data: { agentInvoked: false } };
      }
      if (opts.nextPlanMode === 'missing') {
        planModeEnabled = undefined;
        return { success: true, data: { agentInvoked: false } };
      }
      const next = opts.nextPlanMode ?? cmd.message === '/plan on';
      planModeEnabled = next;
      sync.onCommandOutput({ type: 'command_output', text: next ? 'Plan mode on.' : 'Plan mode off.' });
      return { success: true, data: { agentInvoked: false } };
    }
    if (cmd.type === 'get_session_stats') {
      return { success: true, data: { contextUsage: { tokens: 2048, contextWindow: 128000 } } };
    }
    if (cmd.type === 'get_available_commands') {
      return { success: true, data: { commands: [{ name: 'review', description: 'Review diff' }] } };
    }
    return { success: true, data: {} };
  });

  let sync!: OmpRuntimeSync;
  const transport = { request: requestMock };
  const compactCards = new OmpCompactCards({
    emitFrame: (frame) => kernel.applyIntent(frame),
    turnId: () => 1,
    windows: () => ({ engine: sync.engineContextWindow, fallback: sync.fallbackContextWindow }),
    refreshUsage: (ms) => sync.refreshContextUsage(undefined, ms),
  });

  sync = new OmpRuntimeSync({
    emitFrame: (f) => kernel.applyIntent(f),
    compactCards,
    getInitialModelId: () => 'openai/gpt-5',
    getResumeSessionIdOpt: () => undefined,
    isDisposed: () => false,
    getTransport: () => transport,
    requireTransport: () => transport,
    getActiveTurn: () => undefined,
    openTurn: () => 1,
    settleTurn: () => {},
    setEngineSessionId: () => {},
    requestQuiet: async (cmd) => {
      await requestMock(cmd);
    },
    emitError: (source, message, code) => events.push({ type: 'error', source, message, ...(code ? { code } : {}) }),
    emitPlanUpdate: (turnId, entries, sessionLevel) =>
      events.push({ type: 'plan.update', turnId, ...(sessionLevel ? { sessionLevel: true } : {}), entries }),
    emitUsageUpdate: (used, size, origin) =>
      events.push({ type: 'usage.update', used, size, ...(origin ? { origin } : {}) }),
    emitGoalUpdate: (goal) => events.push({ type: 'goal.update', goal }),
    emitThinkingUpdate: (current, available, model) =>
      events.push({ type: 'thinking.update', current, available, ...(model ? { model } : {}) }),
    emitModes: () =>
      events.push({ type: 'modes.update', current: 'default', available: ['default', 'auto', 'yolo'], planMode: sync.planMode }),
  });

  return { sync, events, requestMock };
}

describe('OmpRuntimeSync', () => {
  it('hydrates model info, plan todo seed, and context usage during handshake', async () => {
    const { sync, events } = setup();
    await sync.postSpawnHandshake();
    await sync.commandsReady;
    expect(sync.engineContextWindow).toBe(128000);
    expect(sync.modelEfforts).toEqual(['low', 'high']);
    expect(events.some((e) => e.type === 'plan.update' && e.sessionLevel === true)).toBe(true);
    expect(events.some((e) => e.type === 'commands.update')).toBe(true);

    const tokens = await sync.refreshContextUsage('model-switch');
    expect(tokens).toBe(2048);
    expect(events).toContainEqual({ type: 'usage.update', used: 2048, size: 128000, origin: 'model-switch' });
  });

  it('deduplicates repeated goal snapshots and updates thinking level', () => {
    const { sync, events } = setup();
    sync.emitGoal({ objective: 'ship', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 });
    sync.emitGoal({ objective: 'ship', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 });
    expect(events.filter((e) => e.type === 'goal.update')).toHaveLength(1);

    sync.onThinkingLevelChanged({ type: 'thinking_level_changed', thinkingLevel: 'high' });
    expect(events).toContainEqual({
      type: 'thinking.update',
      current: 'high',
      available: [],
      model: 'openai/gpt-5',
    });
  });

  it('19.8.8 requiresEffort 模型不提供 Off，suppressWhenOff 仍保留 Off', () => {
    const { sync } = setup();
    sync.applyModelInfo({
      provider: 'openai',
      id: 'gpt-5',
      thinking: { efforts: ['off', 'low', 'high'], requiresEffort: true },
    });
    expect(sync.modelEfforts).toEqual(['low', 'high']);
    sync.applyModelInfo({
      provider: 'openai',
      id: 'gpt-5',
      thinking: { efforts: ['off', 'low'], requiresEffort: true, suppressWhenOff: true },
    });
    expect(sync.modelEfforts).toEqual(['off', 'low']);
  });

  it('恢复时从 get_state.goal 水合目标，后续编辑走 /goal set 而非 create', async () => {
    const { sync, requestMock } = setup({
      goal: { objective: '旧目标', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 },
    });
    await sync.postSpawnHandshake();
    await sync.setGoal('新目标');
    expect(
      requestMock.mock.calls.some(
        ([cmd]) => cmd.type === 'prompt' && cmd.message === '/goal set 新目标',
      ),
    ).toBe(true);
    expect(requestMock.mock.calls.some(([cmd]) => cmd.type === 'goal' && cmd.op === 'create')).toBe(false);
  });

  it('hydrates planModeEnabled, toggles via /plan on|off without notice noise, and surfaces refusals or missing fields', async () => {
    const okCtx = setup({ initialPlanModeEnabled: true });
    await okCtx.sync.postSpawnHandshake();
    expect(okCtx.sync.planMode).toBe(true);
    await okCtx.sync.setPlanMode(false);
    expect(okCtx.sync.planMode).toBe(false);
    expect(okCtx.events.some((e) => e.type === 'system.notice')).toBe(false);
    expect(okCtx.events.filter((e) => e.type === 'modes.update').at(-1)).toMatchObject({ planMode: false });

    okCtx.sync.onCommandOutput({ type: 'command_output', text: 'Plan mode on.' });
    expect(okCtx.sync.planMode).toBe(true);
    expect(okCtx.events.some((e) => e.type === 'system.notice' && e.text === 'Plan mode on.')).toBe(true);

    const rejectCtx = setup({ nextPlanMode: 'reject' });
    await expect(rejectCtx.sync.setPlanMode(true)).rejects.toThrow(/Exit goal mode first/);
    expect(rejectCtx.sync.planMode).toBe(false);
    expect(rejectCtx.events.some((e) => e.type === 'system.notice')).toBe(false);

    const legacyCtx = setup({ initialPlanModeEnabled: 'missing', nextPlanMode: 'missing' });
    await expect(legacyCtx.sync.setPlanMode(true)).rejects.toThrow(/19\.8\.3/);
  });
});
