import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, ErrorRetryRateLimitPolicy, PlanEntry } from '@shared/types';
import { QuestionKernelController, SteerKernelController, TurnLifecycleKernel, questionSettleReasonOfStop } from '../ir';
import { CLAUDE_PROTOCOL_PROFILE } from '../plugins/claude.plugin';
import { TurnUsageAccumulator } from '../turnUsage';
import { ClaudeAgentInit } from './claudeAgentInit';
import { ClaudeControlPlane } from './claudeControlPlane';
import { ClaudeGoalRuntime } from './claudeGoalRuntime';
import { ClaudeMessageRouter } from './claudeMessageRouter';
import { ClaudeResultRouter } from './claudeResultRouter';
import { ClaudeSubagents } from './claudeSubagents';
import { ClaudeSystemRouter } from './claudeSystemRouter';
import { ClaudeWorkflows } from './claudeWorkflows';
import { decodeClaudeInboundObject } from './claudeWireDecoder';

function decodeSystem(raw: Record<string, unknown>) {
  const out = decodeClaudeInboundObject(raw).event;
  if (out.kind !== 'system') throw new Error(`expected system event, got ${out.kind}`);
  return { system: out.system, sessionId: out.sessionId };
}

function decodeResult(raw: Record<string, unknown>) {
  const out = decodeClaudeInboundObject(raw).event;
  if (out.kind !== 'result') throw new Error(`expected result event, got ${out.kind}`);
  return out;
}

function setup(options?: {
  getRateLimitPolicy?: () => ErrorRetryRateLimitPolicy;
  abortBlockedRetry?: (turnId: number, opts?: { escalate?: boolean }) => Promise<void> | void;
}) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'sess-1',
    engine: 'claude',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
  });
  const emitFrame = (f: Parameters<typeof kernel.applyIntent>[0]) => kernel.applyIntent(f);
  const toolCards = kernel.toolCards;
  let turnId = 1;
  let caps = new Set<string>();
  let resolvedModel = '';
  let overflowTokens = 0;
  const agentInit = new ClaudeAgentInit(
    {
      emitFrame,
      toolCards,
      hasChild: () => false,
      send: () => true,
      getCwd: () => '/tmp/proj',
      getCliEntry: () => undefined,
      getMode: () => 'default',
      getPlan: () => false,
      getPendingModePushCount: () => 0,
      getTurnId: () => turnId,
      emitSubagentsUpdate: vi.fn(),
    },
    {},
  );
  const workflows = new ClaudeWorkflows({
    toolCards,
    backgroundUsage: new TurnUsageAccumulator(),
    getCwd: () => '/tmp/proj',
    getTurnId: () => turnId,
    registerBackground: () => true,
    settleBackground: vi.fn(),
    revokeBackground: vi.fn(),
    isBackgroundAlive: () => true,
    onMonitorSettled: vi.fn(),
  });
  const subagents = new ClaudeSubagents({
    toolCards,
    getSessionId: () => 'sess-1',
    getTurnId: () => turnId,
    isDisposed: () => false,
    isTurnActive: () => true,
    hasInFlightForegroundWork: () => false,
    getLastActivityAt: () => Date.now(),
    getLastUsage: () => undefined,
    tryHandleMonitorNotification: (ev) => workflows.tryHandleMonitorNotification(ev),
    cancelOpenMonitorCards: (cb) => workflows.cancelOpenMonitorCards(cb),
    countAliveMonitors: () => workflows.countAliveMonitors(),
    emitBackgroundStatus: (s) => events.push({ type: 'background.status', ...s }),
    backgroundProfile: CLAUDE_PROTOCOL_PROFILE.background,
    finishTurn: vi.fn(),
  });
  const questionKernel = new QuestionKernelController(CLAUDE_PROTOCOL_PROFILE.question, kernel);
  const controlPlane = new ClaudeControlPlane({
    kernel,
    steerKernel: new SteerKernelController(CLAUDE_PROTOCOL_PROFILE.steer, kernel),
    emitQuestionCard: vi.fn(),
    hasChild: () => false,
    send: () => true,
    hasCapability: (c) => caps.has(c),
    captureSession: vi.fn(),
    buildUserContent: (t) => [{ type: 'text', text: t }],
    getMode: () => 'default',
    isUnattended: () => false,
    isDisposed: () => false,
    isPromptActive: () => true,
    isInjectedTurnActive: () => false,
    getTurnId: () => turnId,
    pauseTurnWatchdog: vi.fn(),
    resumeTurnWatchdog: vi.fn(),
    onGoalProposalApproved: vi.fn(),
    questionKernel,
    settleQuestionsOnTurnEnd: (opts) =>
      questionKernel.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason: questionSettleReasonOfStop(opts.stopReason, opts.userStopped),
        ...(opts.turnId === undefined ? {} : { turnId: opts.turnId }),
        forceSettle: true,
        emitResolved: true,
      }),
  });
  const goalRuntime = new ClaudeGoalRuntime(
    {
      emitFrame,
      emitGoalUpdate: (goal) => events.push({ type: 'goal.update', goal }),
      emitUsageUpdate: (used, size) => events.push({ type: 'usage.update', used, size }),
      hasChild: () => false,
      send: () => true,
      sendInterrupt: vi.fn(),
      captureSession: vi.fn(),
      getTurnId: () => turnId,
      isDisposed: () => false,
      isPromptActive: () => true,
      getResetPendingOldSessionId: () => undefined,
      isResumingSpawn: () => false,
      hasCurrentTurnActivity: () => false,
      clearCancelRequested: vi.fn(),
    },
    { mode: 'default', plan: false },
  );
  const messageRouter = new ClaudeMessageRouter({
    emitFrame,
    toolCards,
    subagents,
    workflows,
    agentInit,
    getCwd: () => '/tmp/proj',
    getTurnId: () => turnId,
    isInternalCommandDone: () => false,
    updateLastApiInputTokens: vi.fn(),
    emitPlanUpdate: (tid: number, entries: PlanEntry[]) => events.push({ type: 'plan.update', turnId: tid, entries }),
  });
  const systemRouter = new ClaudeSystemRouter({
    emitFrame,
    toolCards,
    agentInit,
    controlPlane,
    goalRuntime,
    messageRouter,
    subagents,
    workflows,
    captureSession: vi.fn(),
    setEngineCapabilities: (next) => {
      caps = next;
    },
    clearOwnSessionId: vi.fn(),
    setResolvedModel: (m) => {
      resolvedModel = m;
    },
    beginInjectedTurn: () => {
      turnId += 1;
    },
    getTurnId: () => turnId,
    isPromptActive: () => true,
    isTurnHeld: () => subagents.turnHeld,
    setTurnHeld: (h) => {
      subagents.turnHeld = h;
    },
    recordCompactOverflowTokens: (used) => {
      overflowTokens = used;
      events.push({ type: 'usage.update', used, size: 0 });
    },
    ...(options?.getRateLimitPolicy ? { getRateLimitPolicy: options.getRateLimitPolicy } : {}),
    ...(options?.abortBlockedRetry ? { abortBlockedRetry: options.abortBlockedRetry } : {}),
  });
  const resultRouter = new ClaudeResultRouter(
    {
      kernel,
      usageProfile: CLAUDE_PROTOCOL_PROFILE.usage,
      toolCards,
      subagents,
      workflows,
      controlPlane,
      goalRuntime,
      messageRouter,
      systemRouter,
      captureSession: vi.fn(),
      getResetPendingOldSessionId: () => undefined,
      getModelId: () => 'claude-sonnet-4-6',
      getResolvedModel: () => resolvedModel,
      getTurnId: () => turnId,
      isDisposed: () => false,
      isPromptActive: () => true,
      hasTurnDone: () => true,
      completeTurnDone: vi.fn(),
      clearTurnTimersOnFinish: vi.fn(),
      emitUsageUpdate: vi.fn(),
    },
    false,
  );
  return {
    systemRouter,
    resultRouter,
    events,
    subagents,
    messageRouter,
    getCaps: () => caps,
    getResolvedModel: () => resolvedModel,
    getOverflowTokens: () => overflowTokens,
  };
}

describe('ClaudeSystemRouter', () => {
  it('filters TUI commands on init, captures capabilities, and emits compact boundary usage', () => {
    const { systemRouter, events, getCaps, getResolvedModel } = setup();
    const init = decodeSystem({
      type: 'system',
      subtype: 'init',
      model: 'claude-sonnet-4-6',
      capabilities: ['msg_lifecycle_v1'],
      slash_commands: ['clear', 'color', 'COLOR', '__internal', 'effort'],
      skills: ['review'],
    });
    systemRouter.handleSystem(init.system, init.sessionId);
    expect(getResolvedModel()).toBe('claude-sonnet-4-6');
    expect(getCaps().has('msg_lifecycle_v1')).toBe(true);
    const cmds = events.find((e) => e.type === 'commands.update');
    expect(cmds && 'commands' in cmds ? cmds.commands : []).toEqual([
      { name: 'clear', source: 'non-skill' },
      { name: 'effort', source: 'non-skill' },
      { name: 'review', source: 'skill' },
    ]);

    // 大小写冲突时优先保留 ev.skills 的权威拼写（'review' 胜过 'Review'）。
    const evCountBefore = events.length;
    const initDup = decodeSystem({
      type: 'system',
      subtype: 'init',
      slash_commands: ['Review', 'effort'],
      skills: ['review'],
    });
    systemRouter.handleSystem(initDup.system, initDup.sessionId);
    const dupCmds = events.slice(evCountBefore).find((e) => e.type === 'commands.update');
    expect(dupCmds && 'commands' in dupCmds ? dupCmds.commands : []).toEqual([
      { name: 'review', source: 'skill' },
      { name: 'effort', source: 'non-skill' },
    ]);

    // 旧 CLI/残帧缺省 skills 字段时，不得把 slash_commands 误标成 non-skill（省略 source）。
    const evCountNoSkills = events.length;
    const initNoSkills = decodeSystem({
      type: 'system',
      subtype: 'init',
      slash_commands: ['my-skill', 'clear'],
    });
    systemRouter.handleSystem(initNoSkills.system, initNoSkills.sessionId);
    const noSkillCmds = events.slice(evCountNoSkills).find((e) => e.type === 'commands.update');
    const noSkillRows = noSkillCmds && 'commands' in noSkillCmds ? noSkillCmds.commands : [];
    expect(noSkillRows).toEqual([{ name: 'my-skill' }, { name: 'clear' }]);
    expect('source' in noSkillRows[0]!).toBe(false);
    expect('source' in noSkillRows[1]!).toBe(false);

    systemRouter.compactPromptActive = true;
    const cb = decodeSystem({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { pre_tokens: 80000, post_tokens: 12000 },
    });
    systemRouter.handleSystem(cb.system, cb.sessionId);
    expect(systemRouter.compactCardSettled).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'usage.update', used: 12000, size: 0 });
  });

  it('guards task_started against child subagent tool_use_ids and emits retry threshold notice once', () => {
    const { systemRouter, events, subagents, messageRouter, getOverflowTokens } = setup();
    messageRouter.subagentToolUseIds.add('sub-child-1');
    const ts = decodeSystem({ type: 'system', subtype: 'task_started', tool_use_id: 'sub-child-1', is_backgrounded: true });
    systemRouter.handleSystem(ts.system, ts.sessionId);
    expect(subagents.asyncTaskIds.has('sub-child-1')).toBe(false);

    for (let i = 1; i <= 4; i++) {
      const retry = decodeSystem({ type: 'system', subtype: 'api_retry', attempt: i, error: 'rate limit' });
      systemRouter.handleSystem(retry.system, retry.sessionId);
    }
    expect(events.filter((e) => e.type === 'system.notice').length).toBe(1);

    systemRouter.compactPromptActive = false;
    const compactFail = decodeSystem({
      type: 'system',
      subtype: 'status',
      compact_result: 'failed',
      compact_error: 'prompt is too long: 205000 tokens > 200000 maximum',
    });
    systemRouter.handleSystem(compactFail.system, compactFail.sessionId);
    expect(getOverflowTokens()).toBe(205000);
    expect(events.some((e) => e.type === 'tool.upsert' && e.toolKind === 'compact' && e.status === 'failed')).toBe(true);
  });

  it('intercepts hard quota and 429 never policy in api_retry once, aborts turn, and settles as error', () => {
    const abortQuota = vi.fn();
    const hQuota = setup({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortQuota });
    const quotaRetry = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 5,
      error: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      error_status: 429,
    });
    hQuota.systemRouter.handleSystem(quotaRetry.system, quotaRetry.sessionId);
    hQuota.systemRouter.handleSystem(quotaRetry.system, quotaRetry.sessionId);

    expect(abortQuota).toHaveBeenCalledTimes(1);
    expect(hQuota.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(hQuota.events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });

    const abortedRes = decodeResult({
      type: 'result',
      subtype: 'success',
      is_error: true,
      terminal_reason: 'aborted_streaming',
      result: 'aborted',
      duration_ms: 50,
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
    });
    hQuota.resultRouter.handleResult(abortedRes);
    expect(hQuota.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(hQuota.events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });

    const abortNever = vi.fn();
    const hNever = setup({ getRateLimitPolicy: () => 'never', abortBlockedRetry: abortNever });
    const rateRetry = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 5,
      error: 'HTTP 429 Too Many Requests',
      error_status: 429,
    });
    hNever.systemRouter.handleSystem(rateRetry.system, rateRetry.sessionId);
    expect(abortNever).toHaveBeenCalledTimes(1);
    expect(hNever.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(hNever.events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });
    hNever.resultRouter.handleResult(abortedRes);
    expect(hNever.events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
  });

  it('retries abortBlockedRetry on next blocked api_retry frame when previous cancel rejected, emitting error only once', async () => {
    const abortFlaky = vi.fn().mockRejectedValueOnce(new Error('interrupt failed')).mockResolvedValue(undefined);
    const h = setup({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortFlaky });
    const quotaRetry = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 5,
      error: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      error_status: 429,
    });
    h.systemRouter.handleSystem(quotaRetry.system, quotaRetry.sessionId);
    await Promise.resolve();
    await Promise.resolve();
    h.systemRouter.handleSystem(quotaRetry.system, quotaRetry.sessionId);
    await Promise.resolve();
    expect(abortFlaky).toHaveBeenCalledTimes(2);
    expect(h.events.filter((e) => e.type === 'error')).toHaveLength(1);

    // P0-2: 首次取消确认成功后若推进到 attempt=2，作废确认并传 escalate:true
    const abortEsc = vi.fn().mockResolvedValue(undefined);
    const hEsc = setup({ getRateLimitPolicy: () => 'delay', abortBlockedRetry: abortEsc });
    const retry1 = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 5,
      error: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      error_status: 429,
    });
    const retry2 = decodeSystem({
      type: 'system',
      subtype: 'api_retry',
      attempt: 2,
      max_retries: 5,
      error: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      error_status: 429,
    });
    hEsc.systemRouter.handleSystem(retry1.system, retry1.sessionId);
    await Promise.resolve();
    await Promise.resolve();
    expect(abortEsc).toHaveBeenNthCalledWith(1, 1, { escalate: false });
    hEsc.systemRouter.handleSystem(retry2.system, retry2.sessionId);
    await Promise.resolve();
    expect(abortEsc).toHaveBeenCalledTimes(2);
    expect(abortEsc).toHaveBeenNthCalledWith(2, 1, { escalate: true });
    expect(hEsc.events.filter((e) => e.type === 'error')).toHaveLength(1);
  });

  it('registers auto-backgrounded/resumed task_started with description title and settles by key without resurrecting settled ids', () => {
    const { systemRouter, events, subagents } = setup();
    const started = decodeSystem({
      type: 'system',
      subtype: 'task_started',
      task_id: 't-resumed',
      tool_use_id: 'send-msg-1',
      task_type: 'local_agent',
      is_backgrounded: true,
      description: 'Review final browser implementation\nfollow-up check',
    });
    systemRouter.handleSystem(started.system, started.sessionId);
    expect(subagents.bg.alive).toBe(1);
    expect(subagents.bg.isAlive('send-msg-1')).toBe(true);
    expect(subagents.bgTaskToolUses.has('send-msg-1')).toBe(true);
    expect(events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({
      change: 'started',
      alive: 1,
      pending: 0,
      title: 'Review final browser implementation follow-up check',
    });

    const notified = decodeSystem({
      type: 'system',
      subtype: 'task_notification',
      task_id: 't-resumed',
      tool_use_id: 'send-msg-1',
      status: 'completed',
    });
    systemRouter.handleSystem(notified.system, notified.sessionId);
    expect(subagents.bg.alive).toBe(0);
    expect(subagents.bg.pending).toBe(1);
    expect(subagents.bg.isAlive('send-msg-1')).toBe(false);
    expect(events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({
      change: 'terminated',
      alive: 0,
      pending: 1,
      title: 'Review final browser implementation follow-up check',
    });

    // Late task_started for a tombstoned/already-settled toolUseId must not re-track it or leak titles/cards.
    const upsertsBeforeLate = events.filter((e) => e.type === 'tool.upsert').length;
    systemRouter.handleSystem(started.system, started.sessionId);
    expect(subagents.bg.alive).toBe(0);
    expect(subagents.bgTaskToolUses.has('send-msg-1')).toBe(false);
    expect(subagents.bgTaskTitles.has('send-msg-1')).toBe(false);
    expect(subagents.asyncTaskIds.has('send-msg-1')).toBe(false);
    expect(subagents.taskIdToToolUse.has('t-resumed')).toBe(false);
    expect(events.filter((e) => e.type === 'tool.upsert')).toHaveLength(upsertsBeforeLate);
  });

  it('keeps bgSniffedToolUses intact when task_started arrives before run_in_background tool_use (receipt & revoke)', () => {
    const hErr = setup();
    const bashStartErr = decodeSystem({
      type: 'system',
      subtype: 'task_started',
      task_id: 't-early-err',
      tool_use_id: 'bash-early-err',
      task_type: 'local_bash',
      is_backgrounded: true,
      description: 'Early started bash rejected',
    });
    hErr.systemRouter.handleSystem(bashStartErr.system, bashStartErr.sessionId);
    const useErr = decodeClaudeInboundObject({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'bash-early-err', name: 'Bash', input: { command: 'npm test', run_in_background: true } },
        ],
      },
    }).event;
    if (useErr.kind !== 'assistant') throw new Error('expected assistant');
    hErr.messageRouter.handleMessage(useErr);
    expect(hErr.subagents.bgSniffedToolUses.has('bash-early-err')).toBe(true);
    expect(hErr.subagents.bgTaskTitles.get('bash-early-err')).toBe('Early started bash rejected');

    const resErr = decodeClaudeInboundObject({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'bash-early-err', content: 'denied', is_error: true }] },
    }).event;
    if (resErr.kind !== 'user') throw new Error('expected user');
    hErr.messageRouter.handleMessage(resErr);
    expect(hErr.subagents.bg.alive).toBe(0);
    expect(hErr.subagents.bgTaskTitles.has('bash-early-err')).toBe(false);
    expect(hErr.events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({
      change: 'reset',
      alive: 0,
      pending: 0,
    });

    // Late task_started after revoke must not emit a ghost background card or leak maps.
    const upsertsBeforeLate = hErr.events.filter((e) => e.type === 'tool.upsert').length;
    hErr.systemRouter.handleSystem(bashStartErr.system, bashStartErr.sessionId);
    expect(hErr.subagents.bg.alive).toBe(0);
    expect(hErr.subagents.bgTaskTitles.has('bash-early-err')).toBe(false);
    expect(hErr.subagents.asyncTaskIds.has('bash-early-err')).toBe(false);
    expect(hErr.subagents.taskIdToToolUse.has('t-early-err')).toBe(false);
    expect(hErr.events.filter((e) => e.type === 'tool.upsert')).toHaveLength(upsertsBeforeLate);

    // Same early-arrival ordering with successful receipt: must stay background receipt, not complete early.
    const hOk = setup();
    const bashStartOk = decodeSystem({
      type: 'system',
      subtype: 'task_started',
      task_id: 't-early-ok',
      tool_use_id: 'bash-early-ok',
      task_type: 'local_bash',
      is_backgrounded: true,
      description: 'Early started bash running',
    });
    hOk.systemRouter.handleSystem(bashStartOk.system, bashStartOk.sessionId);
    const useOk = decodeClaudeInboundObject({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'bash-early-ok', name: 'Bash', input: { command: 'npm test', run_in_background: true } },
        ],
      },
    }).event;
    if (useOk.kind !== 'assistant') throw new Error('expected assistant');
    hOk.messageRouter.handleMessage(useOk);
    const resOk = decodeClaudeInboundObject({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'bash-early-ok', content: 'Command running in background', is_error: false }] },
    }).event;
    if (resOk.kind !== 'user') throw new Error('expected user');
    hOk.messageRouter.handleMessage(resOk);
    const cardFrames = hOk.events.filter(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'bash-early-ok',
    );
    expect(cardFrames.at(-1)?.status).not.toBe('completed');
    expect(cardFrames.at(-1)?.content).toMatchObject({ background: true, receipt: true });
    expect(hOk.subagents.bg.alive).toBe(1);
  });

  it('rolls back and keeps receipt/title sanitized for auto-backgrounded local_bash and local_agent without run_in_background', () => {
    // A: local_bash auto-backgrounded (no run_in_background) rejected by tool_result(is_error: true)
    const hBashErr = setup();
    const useBashErr = decodeClaudeInboundObject({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'bash-auto-err', name: 'Bash', input: { command: 'npm run dev' } }] },
    }).event;
    if (useBashErr.kind !== 'assistant') throw new Error('expected assistant');
    hBashErr.messageRouter.handleMessage(useBashErr);
    const startBashErr = decodeSystem({
      type: 'system',
      subtype: 'task_started',
      task_id: 't-auto-err',
      tool_use_id: 'bash-auto-err',
      task_type: 'local_bash',
      is_backgrounded: true,
      description: '\u001b[32mAuto bash\u001b[0m\nfailed launch',
    });
    hBashErr.systemRouter.handleSystem(startBashErr.system, startBashErr.sessionId);
    expect(hBashErr.subagents.bgTaskTitles.get('bash-auto-err')).toBe('Auto bash failed launch');
    expect(hBashErr.subagents.bgSniffedToolUses.has('bash-auto-err')).toBe(false);
    expect(hBashErr.subagents.bgTaskToolUses.has('bash-auto-err')).toBe(true);

    const resBashErr = decodeClaudeInboundObject({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'bash-auto-err', content: 'denied', is_error: true }] },
    }).event;
    if (resBashErr.kind !== 'user') throw new Error('expected user');
    hBashErr.messageRouter.handleMessage(resBashErr);
    expect(hBashErr.subagents.bg.alive).toBe(0);
    expect(hBashErr.subagents.bgTaskToolUses.has('bash-auto-err')).toBe(false);
    expect(hBashErr.subagents.bgTaskTitles.has('bash-auto-err')).toBe(false);
    expect(hBashErr.subagents.asyncTaskIds.has('bash-auto-err')).toBe(false);
    expect(hBashErr.subagents.taskIdToToolUse.has('t-auto-err')).toBe(false);
    expect(hBashErr.subagents.bgSniffedToolUses.has('bash-auto-err')).toBe(false);
    expect(hBashErr.events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({
      change: 'reset',
      alive: 0,
      pending: 0,
    });

    // B: local_bash auto-backgrounded (no run_in_background) — real completion tool_result flips background back to false (matches ClaudeAdapter contract), and task_notification settles bg with sanitized title
    const hBashOk = setup();
    const useBashOk = decodeClaudeInboundObject({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'bash-auto-ok', name: 'Bash', input: { command: 'npm run dev' } }] },
    }).event;
    if (useBashOk.kind !== 'assistant') throw new Error('expected assistant');
    hBashOk.messageRouter.handleMessage(useBashOk);
    const startBashOk = decodeSystem({
      type: 'system',
      subtype: 'task_started',
      task_id: 't-auto-ok',
      tool_use_id: 'bash-auto-ok',
      task_type: 'local_bash',
      is_backgrounded: true,
      description: '\u001b[33mAuto bash ok\u001b[0m',
    });
    hBashOk.systemRouter.handleSystem(startBashOk.system, startBashOk.sessionId);
    const resBashOk = decodeClaudeInboundObject({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'bash-auto-ok', content: 'done', is_error: false }] },
    }).event;
    if (resBashOk.kind !== 'user') throw new Error('expected user');
    hBashOk.messageRouter.handleMessage(resBashOk);
    const midFrame = hBashOk.events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'bash-auto-ok')
      .at(-1);
    expect(midFrame?.status).toBe('completed');
    expect(midFrame?.content).toMatchObject({ background: false, text: 'done' });

    const doneBashOk = decodeSystem({
      type: 'system',
      subtype: 'task_notification',
      task_id: 't-auto-ok',
      tool_use_id: 'bash-auto-ok',
      status: 'completed',
      summary: 'server exited 0',
    });
    hBashOk.systemRouter.handleSystem(doneBashOk.system, doneBashOk.sessionId);
    expect(hBashOk.subagents.bg.alive).toBe(0);
    expect(hBashOk.subagents.bg.pending).toBe(1);
    expect(hBashOk.events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({
      change: 'terminated',
      alive: 0,
      pending: 1,
      title: 'Auto bash ok',
    });

    // C: local_agent auto-backgrounded (no run_in_background, no description on task_started) -> falls back to card title, and is_error revokes cleanly
    const hAgentErr = setup();
    const useAgentErr = decodeClaudeInboundObject({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'agent-auto-err', name: 'Agent', input: { description: 'Fallback agent title', prompt: 'go' } }] },
    }).event;
    if (useAgentErr.kind !== 'assistant') throw new Error('expected assistant');
    hAgentErr.messageRouter.handleMessage(useAgentErr);
    const startAgentErr = decodeSystem({
      type: 'system',
      subtype: 'task_started',
      task_id: 't-agent-err',
      tool_use_id: 'agent-auto-err',
      task_type: 'local_agent',
      is_backgrounded: true,
    });
    hAgentErr.systemRouter.handleSystem(startAgentErr.system, startAgentErr.sessionId);
    expect(hAgentErr.subagents.bgTaskTitles.get('agent-auto-err')).toBe('Fallback agent title');

    const resAgentErr = decodeClaudeInboundObject({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'agent-auto-err', content: 'agent failed', is_error: true }] },
    }).event;
    if (resAgentErr.kind !== 'user') throw new Error('expected user');
    hAgentErr.messageRouter.handleMessage(resAgentErr);
    expect(hAgentErr.subagents.bg.alive).toBe(0);
    expect(hAgentErr.subagents.asyncTaskIds.has('agent-auto-err')).toBe(false);
    expect(hAgentErr.subagents.bgTaskToolUses.has('agent-auto-err')).toBe(false);
    expect(hAgentErr.subagents.bgTaskTitles.has('agent-auto-err')).toBe(false);
    expect(hAgentErr.subagents.taskIdToToolUse.has('t-agent-err')).toBe(false);
    const agentFrames = hAgentErr.events.filter(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'agent-auto-err',
    );
    expect(agentFrames.some((f) => f.content?.background === true)).toBe(false);
  });
});
