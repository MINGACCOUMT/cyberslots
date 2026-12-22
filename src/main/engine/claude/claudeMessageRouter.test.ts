import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PlanEntry } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { CLAUDE_PROTOCOL_PROFILE } from '../plugins/claude.plugin';
import { TurnUsageAccumulator } from '../turnUsage';
import { ClaudeAgentInit } from './claudeAgentInit';
import { ClaudeMessageRouter } from './claudeMessageRouter';
import { ClaudeSubagents } from './claudeSubagents';
import { ClaudeWorkflows } from './claudeWorkflows';
import { decodeClaudeInboundObject } from './claudeWireDecoder';

function decodeKind<K extends 'stream_event' | 'assistant' | 'user' | 'tool_progress' | 'tool_use_summary'>(
  kind: K,
  raw: Record<string, unknown>,
) {
  const out = decodeClaudeInboundObject(raw).event;
  if (out.kind !== kind) throw new Error(`expected ${kind}, got ${out.kind}`);
  return out as Extract<typeof out, { kind: K }>;
}
function setup() {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'sess-1',
    engine: 'claude',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
  });
  const emitFrame = (f: Parameters<typeof kernel.applyIntent>[0]) => kernel.applyIntent(f);
  const toolCards = kernel.toolCards;
  let lastApiInput = 0;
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
      getTurnId: () => 1,
      emitSubagentsUpdate: vi.fn(),
    },
    {},
  );
  const workflows = new ClaudeWorkflows({
    toolCards,
    backgroundUsage: new TurnUsageAccumulator(),
    getCwd: () => '/tmp/proj',
    getTurnId: () => 1,
    registerBackground: () => true,
    settleBackground: vi.fn(),
    revokeBackground: vi.fn(),
    isBackgroundAlive: () => true,
    onMonitorSettled: vi.fn(),
  });
  const subagents = new ClaudeSubagents({
    toolCards,
    getSessionId: () => 'sess-1',
    getTurnId: () => 1,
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
  const router = new ClaudeMessageRouter({
    emitFrame,
    toolCards,
    subagents,
    workflows,
    agentInit,
    getCwd: () => '/tmp/proj',
    getTurnId: () => 1,
    isInternalCommandDone: () => false,
    updateLastApiInputTokens: (t) => {
      lastApiInput = t;
    },
    emitPlanUpdate: (turnId: number, entries: PlanEntry[]) => events.push({ type: 'plan.update', turnId, entries }),
  });
  return { router, events, subagents, getLastApiInput: () => lastApiInput };
}

describe('ClaudeMessageRouter', () => {
  it('routes stream deltas, assistant tool_use, tool_progress, summary, and tool_result', () => {
    const { router, events, getLastApiInput } = setup();
    router.handleStreamEvent(
      decodeKind('stream_event', { type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 1500, cache_read_input_tokens: 200 } } } }),
    );
    expect(getLastApiInput()).toBe(1700);

    router.handleStreamEvent(
      decodeKind('stream_event', { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } } }),
    );
    expect(events.some((e) => e.type === 'text.delta' && e.text === 'hello')).toBe(true);

    router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100, output_tokens: 20 },
          content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'README.md' } }],
        },
      }),
    );
    expect(router.toolCallSeen.has('tool-1')).toBe(true);

    router.handleToolProgress(decodeKind('tool_progress', { type: 'tool_progress', tool_use_id: 'tool-1', elapsed_time_seconds: 3 }));
    router.handleToolUseSummary(decodeKind('tool_use_summary', { type: 'tool_use_summary', summary: 'Read docs', preceding_tool_use_ids: ['tool-1'] }));
    router.handleMessage(
      decodeKind('user', {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok', is_error: false }] },
      }),
    );
    expect(router.toolCallSeen.has('tool-1')).toBe(false);
    expect(events.filter((e) => e.type === 'tool.upsert').at(-1)).toMatchObject({ toolCallId: 'tool-1', status: 'completed' });
  });

  it('aggregates TaskCreate/TaskUpdate into ordered plan.update events', () => {
    const { router, events } = setup();
    router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tc-1', name: 'TaskCreate', input: { subject: 'Write tests' } }] },
      }),
    );
    router.handleMessage(
      decodeKind('user', {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'Task #1 created successfully' }] },
      }),
    );
    const planEv = events.filter((e) => e.type === 'plan.update').at(-1);
    expect(planEv && 'entries' in planEv ? planEv.entries : []).toEqual([{ content: 'Write tests', status: 'pending' }]);
  });

  it('registers explicit async agent receipt in bg ledger so keyed termination updates alive and preserves title', () => {
    const { router, subagents, events } = setup();
    router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'agent-implicit-1', name: 'Agent', input: { description: 'Audit async path', prompt: 'check' } },
          ],
        },
      }),
    );
    router.handleMessage(
      decodeKind('user', {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'agent-implicit-1', content: 'Async agent launched successfully. Task ID: t-imp-1' },
          ],
        },
      }),
    );
    expect(subagents.bg.alive).toBe(1);
    expect(subagents.bg.isAlive('agent-implicit-1')).toBe(true);
    expect(subagents.bgTaskToolUses.has('agent-implicit-1')).toBe(true);
    expect(events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({
      change: 'started',
      alive: 1,
      pending: 0,
      title: 'Audit async path',
    });

    subagents.handleTaskNotification({
      subtype: 'task_notification',
      taskId: 't-imp-1',
      toolUseId: 'agent-implicit-1',
      status: 'completed',
      summary: 'done',
    });
    expect(subagents.bg.alive).toBe(0);
    expect(subagents.bg.pending).toBe(1);
    expect(subagents.bg.isAlive('agent-implicit-1')).toBe(false);
    expect(events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({
      change: 'terminated',
      alive: 0,
      pending: 1,
      title: 'Audit async path',
    });
  });

  it('registers structuredAsyncLaunched without English receipt prefix in bg ledger and settles by key', () => {
    const { router, subagents, events } = setup();
    router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'agent-struct-1', name: 'Agent', input: { description: 'Structured async launch', prompt: 'check' } },
          ],
        },
      }),
    );
    router.handleMessage(
      decodeKind('user', {
        type: 'user',
        tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a-struct-1' },
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'agent-struct-1', content: 'Launched.' }],
        },
      }),
    );
    expect(subagents.bg.alive).toBe(1);
    expect(subagents.bg.isAlive('agent-struct-1')).toBe(true);
    expect(subagents.bgTaskToolUses.has('agent-struct-1')).toBe(true);

    subagents.handleTaskNotification({
      subtype: 'task_notification',
      taskId: 't-struct-1',
      toolUseId: 'agent-struct-1',
      status: 'completed',
      summary: 'done',
    });
    expect(subagents.bg.alive).toBe(0);
    expect(subagents.bg.pending).toBe(1);
    expect(subagents.bg.isAlive('agent-struct-1')).toBe(false);
    expect(events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({
      change: 'terminated',
      alive: 0,
      pending: 1,
      title: 'Structured async launch',
    });
  });

  it('does not register or re-add asyncTaskIds when is_error tool_result carries async markers', () => {
    // Without run_in_background
    const h1 = setup();
    h1.router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'agent-err-1', name: 'Agent', input: { description: 'Err async 1', prompt: 'x' } }],
        },
      }),
    );
    h1.router.handleMessage(
      decodeKind('user', {
        type: 'user',
        tool_use_result: { isAsync: true, status: 'async_launched' },
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'agent-err-1', content: 'Async agent launched successfully: failed', is_error: true }],
        },
      }),
    );
    expect(h1.subagents.bg.alive).toBe(0);
    expect(h1.subagents.asyncTaskIds.has('agent-err-1')).toBe(false);
    expect(h1.subagents.bgTaskToolUses.has('agent-err-1')).toBe(false);
    expect(h1.events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'agent-err-1' && e.content?.background === true)).toBe(false);

    // With run_in_background
    const h2 = setup();
    h2.router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'agent-err-2', name: 'Agent', input: { description: 'Err async 2', prompt: 'x', run_in_background: true } }],
        },
      }),
    );
    h2.router.handleMessage(
      decodeKind('user', {
        type: 'user',
        tool_use_result: { isAsync: true, status: 'async_launched' },
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'agent-err-2', content: 'Async agent launched successfully: denied', is_error: true }],
        },
      }),
    );
    expect(h2.subagents.bg.alive).toBe(0);
    expect(h2.subagents.asyncTaskIds.has('agent-err-2')).toBe(false);
    expect(h2.subagents.bgTaskToolUses.has('agent-err-2')).toBe(false);
    expect(h2.subagents.bgTaskTitles.has('agent-err-2')).toBe(false);
    expect(h2.events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'agent-err-2' && e.content?.background === true)).toBe(false);
  });

  it('does not leak bgTaskTitles on foreground or tombstoned tool_use and sanitizes ANSI/multiline bg titles', () => {
    const { router, subagents, events } = setup();
    // Foreground Agent must not populate bgTaskTitles.
    router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'agent-fg-1', name: 'Agent', input: { description: 'Foreground check', prompt: 'x' } }],
        },
      }),
    );
    expect(subagents.bgTaskTitles.has('agent-fg-1')).toBe(false);

    // Background Agent with ANSI + multiline description gets sanitized and tombstoned tool_use does not re-leak title.
    router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'agent-ansi-1', name: 'Agent', input: { description: '\u001b[36mAudit\u001b[0m\nline two', prompt: 'x', run_in_background: true } }],
        },
      }),
    );
    expect(subagents.bgTaskTitles.get('agent-ansi-1')).toBe('Audit line two');
    expect(events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({
      change: 'started',
      title: 'Audit line two',
    });

    subagents.handleTaskNotification({
      subtype: 'task_notification',
      taskId: 't-ansi-1',
      toolUseId: 'agent-ansi-1',
      status: 'completed',
    });
    expect(subagents.bgTaskTitles.has('agent-ansi-1')).toBe(false);

    router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'agent-ansi-1', name: 'Agent', input: { description: 'Late replay', prompt: 'x', run_in_background: true } }],
        },
      }),
    );
    expect(subagents.bgTaskTitles.has('agent-ansi-1')).toBe(false);
    expect(subagents.bg.alive).toBe(0);
  });
});
