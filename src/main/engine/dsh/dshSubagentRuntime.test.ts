import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolCardFrame } from '../toolCard';
import { compatAudit } from '../compatAudit';
import {
  DshSubagentRuntime,
  type DshChildUsageAccOpts,
  type DshChildUsageBuckets,
  type DshSubagentRuntimeHost,
} from './dshSubagentRuntime';
import type { DshNormalizedEvent } from './protocol';

function createHarness() {
  const opens: ToolCardFrame[] = [];
  const settles: ToolCardFrame[] = [];
  const bgRegisters: Array<{ id: string; title: string }> = [];
  const railStarts: Array<{ id: string; label: string }> = [];
  const subagentBgCalls = {
    registered: [] as Array<{ childId?: string; label: string }>,
    settled: [] as Array<string | undefined>,
    boundaries: [] as Array<{ childId: string; kind: string }>,
    jobNotices: [] as Array<string | undefined>,
  };
  const turnAdds: Array<{ raw: DshChildUsageBuckets; opts: DshChildUsageAccOpts }> = [];
  const bgAdds: Array<{ raw: DshChildUsageBuckets; opts: DshChildUsageAccOpts }> = [];
  const streamListeners = new Map<string, (evt: DshNormalizedEvent) => void>();
  const streamUnsubs: string[] = [];

  const hydratedCalls: Array<{ childId: string; callId: string; opts?: { skipProgress?: boolean; usageOnly?: boolean } }> = [];

  let disposed = false;
  let turnRunning = true;
  let turnId = 2;

  const host: DshSubagentRuntimeHost = {
    subscribeSubagent: (_parentSessionId, childId, _mode, cb) => {
      streamListeners.set(childId, cb);
      return () => {
        streamListeners.delete(childId);
        streamUnsubs.push(childId);
      };
    },
    isDisposed: () => disposed,
    getSessionId: () => 'parent-ses',
    getTurnId: () => turnId,
    isTurnRunning: () => turnRunning,
    emitToolOpen: (frame) => opens.push(frame),
    emitToolSettle: (frame) => settles.push(frame),
    registerBg: (id, opts) => bgRegisters.push({ id, title: opts.title }),
    railSubagentStart: (id, label) => railStarts.push({ id, label }),
    subagentBg: {
      register: (childId, label) => subagentBgCalls.registered.push({ childId, label }),
      settle: (childId) => subagentBgCalls.settled.push(childId),
      onTurnBoundary: (childId, kind) => subagentBgCalls.boundaries.push({ childId, kind }),
      settleJobNotice: (text) => subagentBgCalls.jobNotices.push(text),
    },
    addTurnUsage: (raw, opts) => turnAdds.push({ raw, opts }),
    addBackgroundUsage: (raw, opts) => bgAdds.push({ raw, opts }),
    hydrateSubagent: async (childId, callId, opts) => {
      hydratedCalls.push({ childId, callId, opts });
    },
  };

  return {
    rt: new DshSubagentRuntime(host),
    opens,
    settles,
    bgRegisters,
    railStarts,
    subagentBgCalls,
    turnAdds,
    bgAdds,
    hydratedCalls,
    streamListeners,
    streamUnsubs,
    setDisposed: (v: boolean) => {
      disposed = v;
    },
    setTurnRunning: (v: boolean) => {
      turnRunning = v;
    },
    setTurnId: (v: number) => {
      turnId = v;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DshSubagentRuntime', () => {
  it('按 label 精确认领 catalog，unclaimed / unknown mode / external / one-shot 分支正确', () => {
    const h = createHarness();
    const auditSpy = vi.spyOn(compatAudit, 'record');

    h.rt.recordPending({ callId: 'call-1', label: 'worker-a', turnId: 2 });
    // label 缺失时绝不错误认领队列中的 call-1
    h.rt.attachSubagentCatalog('child-wf', undefined, 'one-shot');
    expect(auditSpy).toHaveBeenCalledWith('dsh', 'unknown-event', 'subagent/catalog:unclaimed', expect.any(Object));
    expect(h.rt.pendingSubagents).toHaveLength(1);

    // unknown mode 需补发 bgTracking: 'detached'
    h.rt.attachSubagentCatalog('child-1', 'worker-a', 'unknown', 'reviewer');
    expect(h.rt.pendingSubagents).toHaveLength(0);
    expect(h.subagentBgCalls.registered).toEqual([{ childId: 'child-1', label: 'worker-a' }]);
    expect(
      h.opens.some((f) => f.content?.bgTracking === 'detached' && f.content?.subagent?.name === 'reviewer'),
    ).toBe(true);
    expect(h.streamListeners.has('child-1')).toBe(true);

    // external 不开子流，one-shot 不记入 subagentBackground
    h.rt.recordPending({ callId: 'call-ext', label: 'ext', turnId: 2 });
    h.rt.attachSubagentCatalog('child-ext', 'ext', 'external');
    expect(h.streamListeners.has('child-ext')).toBe(false);

    h.rt.recordPending({ callId: 'call-one', label: 'oneshot', turnId: 2 });
    h.rt.attachSubagentCatalog('child-one', 'oneshot', 'one-shot');
    expect(h.subagentBgCalls.registered.map((r) => r.childId)).toEqual(['child-1', 'child-ext']);
    expect(h.streamListeners.has('child-one')).toBe(true);
  });

  it('settleSubagentDispatch 区分后台作业、continuable 回执、旧版 UUID 与前台结果', () => {
    const h = createHarness();

    h.rt.recordPending({ callId: 'call-job', label: 'job-lbl', turnId: 2 });
    expect(h.rt.settleSubagentDispatch('call-job', 'started background subagent job job-99', false)).toBe(true);
    expect(h.bgRegisters).toEqual([{ id: 'job-99', title: 'background subagent' }]);
    expect(h.railStarts).toEqual([{ id: 'job-99', label: 'background subagent' }]);

    h.rt.recordPending({ callId: 'call-legacy', label: 'legacy-lbl', turnId: 2 });
    const legacyUuid = '12345678-1234-1234-1234-1234567890ab';
    expect(h.rt.settleSubagentDispatch('call-legacy', `started subagent ${legacyUuid}`, false)).toBe(true);
    expect(h.subagentBgCalls.registered).toEqual([{ childId: legacyUuid, label: 'background subagent' }]);

    h.rt.recordPending({ callId: 'call-fg', label: 'fg-lbl', turnId: 2 });
    expect(h.rt.settleSubagentDispatch('call-fg', 'direct result body', true)).toBe(true);
    expect(h.settles).toHaveLength(1);
    expect(h.settles[0]).toMatchObject({ toolCallId: 'call-fg', status: 'failed' });
    expect(h.rt.pendingSubagents.some((p) => p.callId === 'call-fg')).toBe(false);
  });

  it('子流去重、增量/baseline 防双显，及结算后请求 hydrateSubagent 并传入 skipProgress', async () => {
    const h = createHarness();
    h.rt.recordPending({ callId: 'call-s', label: 'streamer', turnId: 2 });
    h.rt.attachSubagentCatalog('child-s', 'streamer', 'continuable');
    const feed = h.streamListeners.get('child-s')!;

    feed({
      kind: 'followSnapshot',
      sessionId: 'child-s',
      cursor: 5,
      events: [{ kind: 'assistantBaseline', sessionId: 'child-s', attemptId: 'att-1', text: 'Hel', thinking: '' }],
      modelSelection: { provider: 'anthropic', model: 'claude' },
    });
    // seq <= cursor 被丢弃
    feed({ kind: 'textDelta', sessionId: 'child-s', text: 'stale', seq: 4 });
    // assistantBaseline 只补增量后尚未入流的后缀
    feed({ kind: 'assistantBaseline', sessionId: 'child-s', attemptId: 'att-1', text: 'Hello ', thinking: '' });
    feed({ kind: 'textDelta', sessionId: 'child-s', attemptId: 'att-1', text: 'world' });
    // deltaSeen=true 时 assistantSettled 不重复推送全文
    feed({ kind: 'assistantSettled', sessionId: 'child-s', turn: 1, step: 1, text: 'Hello world', thinking: 'ponder', seq: 6 });

    h.rt.settleSubagent('child-s', 'Background subagent child-s finished and will do no further work unless you send it more.', 'final result');
    expect(h.streamUnsubs).toEqual(['child-s']);
    expect(h.settles[0]).toMatchObject({ toolCallId: 'call-s', status: 'completed' });
    expect(h.hydratedCalls).toEqual([{ childId: 'child-s', callId: 'call-s', opts: { skipProgress: true } }]);

    // 已结算卡再次收到终态帧只做 usageOnly hydrate
    h.rt.settleSubagent('child-s', 'Background subagent child-s finished and will do no further work unless you send it more.', 'late');
    expect(h.hydratedCalls[1]).toEqual({ childId: 'child-s', callId: 'call-s', opts: { skipProgress: true, usageOnly: true } });
  });

  it('bookChildUsage 累计差、重置容错、二次结算不双计与 settleJobNotice', async () => {
    const h = createHarness();
    h.rt.recordPending({ callId: 'call-j', label: 'worker-job', turnId: 1 });
    h.rt.attachSubagentCatalog('child-j', 'worker-job', 'one-shot');

    h.rt.bookChildUsage('child-j', {
      totalTokens: 150,
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
      calls: 2,
      toolCalls: 1,
    }, 'turn-or-background');
    // 同快照重复入账增量 0
    h.rt.bookChildUsage('child-j', {
      totalTokens: 150,
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
      calls: 2,
      toolCalls: 1,
    }, 'turn-or-background');
    // 上游回退重置时按新全量入账
    h.rt.bookChildUsage('child-j', {
      totalTokens: 40,
      usage: { input: 30, cacheRead: 0, cacheWrite: 0, output: 10 },
      calls: 1,
      toolCalls: 0,
    }, 'background');

    expect(h.turnAdds).toHaveLength(0); // view.turnId (1) !== host.getTurnId() (2) -> 进 backgroundUsage
    expect(h.bgAdds).toHaveLength(2);
    expect(h.bgAdds[0]!.raw.input).toBe(100);
    expect(h.bgAdds[1]!.raw.input).toBe(30);
    expect(h.rt.childTotalTokens('child-j')).toBe(40);

    h.rt.settleJobNotice('Background job for subagent worker-job [status: completed]', 'job text');
    expect(h.subagentBgCalls.jobNotices).toEqual(['job text']);
    expect(h.settles[0]).toMatchObject({ toolCallId: 'call-j', status: 'completed' });
  });

  it('assistantBaseline 与 assistantSettled 均先推 think 后推 text，且基线已推段不被 settlement 重复追加', () => {
    const h = createHarness();
    h.rt.recordPending({ callId: 'call-ord', label: 'ordered', turnId: 2 });
    h.rt.attachSubagentCatalog('child-ord', 'ordered', 'continuable');
    const feed = h.streamListeners.get('child-ord')!;

    feed({ kind: 'assistantBaseline', sessionId: 'child-ord', attemptId: 'att-1', text: 'first body', thinking: 'first think' });
    feed({ kind: 'assistantSettled', sessionId: 'child-ord', turn: 1, step: 1, text: 'first body', thinking: 'first think', seq: 1 });
    feed({ kind: 'assistantSettled', sessionId: 'child-ord', turn: 1, step: 2, text: 'second body', thinking: 'second think', seq: 2 });
    h.rt.settleSubagent('child-ord', 'Background subagent child-ord finished.', 'done');

    const transcript = h.opens.flatMap((f) => f.content?.progress?.transcript ?? []);
    const bySeq = new Map<number, { kind: string; text?: string }>();
    for (const entry of transcript) bySeq.set(entry.seq, { kind: entry.kind, text: entry.text });
    const ordered = [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => [v.kind, v.text]);
    expect(ordered).toEqual([
      ['think', 'first think'],
      ['text', 'first body'],
      ['think', 'second think'],
      ['text', 'second body'],
    ]);
  });

  it('P1-2：部分 assistantBaseline 后丢增量直达 settlement，仍按前缀差补齐剩余正文与思考尾部（不漏尾、不插段）', () => {
    const h = createHarness();
    h.rt.recordPending({ callId: 'call-tail', label: 'partial', turnId: 2 });
    h.rt.attachSubagentCatalog('child-tail', 'partial', 'continuable');
    const feed = h.streamListeners.get('child-tail')!;

    feed({ kind: 'assistantBaseline', sessionId: 'child-tail', attemptId: 'att-1', text: 'Hel', thinking: 'Th' });
    // 丢 delta 直达更长 settlement
    feed({ kind: 'assistantSettled', sessionId: 'child-tail', turn: 1, step: 1, text: 'Hello', thinking: 'Think', seq: 1 });
    // 已有正文时到达的 late thinking 基线暂缓到 settlement 收口
    feed({ kind: 'textDelta', sessionId: 'child-tail', attemptId: 'att-2', text: 'Part1' });
    feed({ kind: 'assistantBaseline', sessionId: 'child-tail', attemptId: 'att-2', text: 'Part1Part2', thinking: 'LateThink' });
    feed({ kind: 'assistantSettled', sessionId: 'child-tail', turn: 1, step: 2, text: 'Part1Part2', thinking: 'LateThink', seq: 2 });
    h.rt.settleSubagent('child-tail', 'Background subagent child-tail finished.', 'done');

    const transcript = h.opens.flatMap((f) => f.content?.progress?.transcript ?? []);
    const bySeq = new Map<number, { kind: string; text?: string }>();
    for (const entry of transcript) bySeq.set(entry.seq, { kind: entry.kind, text: entry.text });
    const ordered = [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => [v.kind, v.text]);
    const fullThink = ordered.filter(([k]) => k === 'think').map(([, t]) => t).join('');
    const fullText = ordered.filter(([k]) => k === 'text').map(([, t]) => t).join('');
    expect(fullThink).toBe('ThinkLateThink');
    expect(fullText).toBe('HelloPart1Part2');
    // step 2 的正文 Part1Part2 必须完整连续，不被 LateThink 拆成两段
    const lastTwo = ordered.slice(-2);
    expect(lastTwo).toEqual([
      ['text', 'Part1Part2'],
      ['think', 'LateThink'],
    ]);
  });

  it('Round 2 P1-2：混合 late thinkingDelta/baseline 绝不插段漏思考；attempt 切换、toolCall 与 stopChildStream 均冲刷暂存思考', () => {
    const readOrdered = (h: ReturnType<typeof createHarness>) => {
      const transcript = h.opens.flatMap((f) => f.content?.progress?.transcript ?? []);
      const bySeq = new Map<number, { kind: string; text?: string }>();
      for (const entry of transcript) bySeq.set(entry.seq, { kind: entry.kind, text: entry.text });
      return [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => [v.kind, v.text]);
    };

    // 1) Kimi Round 2 精确反例：A → baseline(AB, T) → thinkingDelta(T2) → C → settled(ABC, TT2)
    const h1 = createHarness();
    h1.rt.recordPending({ callId: 'call-m1', label: 'mix', turnId: 2 });
    h1.rt.attachSubagentCatalog('child-m1', 'mix', 'continuable');
    const feed1 = h1.streamListeners.get('child-m1')!;
    feed1({ kind: 'textDelta', sessionId: 'child-m1', attemptId: 'a1', text: 'A' });
    feed1({ kind: 'assistantBaseline', sessionId: 'child-m1', attemptId: 'a1', text: 'AB', thinking: 'T' });
    feed1({ kind: 'thinkingDelta', sessionId: 'child-m1', attemptId: 'a1', text: 'T2' });
    feed1({ kind: 'textDelta', sessionId: 'child-m1', attemptId: 'a1', text: 'C' });
    feed1({ kind: 'assistantSettled', sessionId: 'child-m1', turn: 1, step: 1, text: 'ABC', thinking: 'TT2', seq: 1 });
    h1.rt.settleSubagent('child-m1', 'Background subagent child-m1 finished.', 'done');
    expect(readOrdered(h1)).toEqual([
      ['text', 'ABC'],
      ['think', 'TT2'],
    ]);

    // 2) 直接 late thinkingDelta 与单独 baseline(AB, T) + textDelta(C) 均不拆段
    const h2 = createHarness();
    h2.rt.recordPending({ callId: 'call-m2', label: 'direct', turnId: 2 });
    h2.rt.attachSubagentCatalog('child-m2', 'direct', 'continuable');
    const feed2 = h2.streamListeners.get('child-m2')!;
    feed2({ kind: 'textDelta', sessionId: 'child-m2', attemptId: 'a1', text: 'A' });
    feed2({ kind: 'thinkingDelta', sessionId: 'child-m2', attemptId: 'a1', text: 'T' });
    feed2({ kind: 'textDelta', sessionId: 'child-m2', attemptId: 'a1', text: 'B' });
    feed2({ kind: 'assistantSettled', sessionId: 'child-m2', turn: 1, step: 1, text: 'AB', thinking: 'T', seq: 1 });
    feed2({ kind: 'textDelta', sessionId: 'child-m2', attemptId: 'a2', text: 'A' });
    feed2({ kind: 'assistantBaseline', sessionId: 'child-m2', attemptId: 'a2', text: 'AB', thinking: 'T' });
    feed2({ kind: 'textDelta', sessionId: 'child-m2', attemptId: 'a2', text: 'C' });
    feed2({ kind: 'assistantSettled', sessionId: 'child-m2', turn: 1, step: 2, text: 'ABC', thinking: 'T', seq: 2 });
    h2.rt.settleSubagent('child-m2', 'Background subagent child-m2 finished.', 'done');
    expect(readOrdered(h2)).toEqual([
      ['text', 'AB'],
      ['think', 'T'],
      ['text', 'ABC'],
      ['think', 'T'],
    ]);

    // 3) attempt 切换、toolCall、stopChildStream 均冲刷未收口 deferredThinking
    const h3 = createHarness();
    h3.rt.recordPending({ callId: 'call-m3', label: 'flush', turnId: 2 });
    h3.rt.attachSubagentCatalog('child-m3', 'flush', 'continuable');
    const feed3 = h3.streamListeners.get('child-m3')!;
    feed3({ kind: 'textDelta', sessionId: 'child-m3', attemptId: 'a1', text: 'One' });
    feed3({ kind: 'assistantBaseline', sessionId: 'child-m3', attemptId: 'a1', text: 'One', thinking: 'Th1' });
    feed3({ kind: 'textDelta', sessionId: 'child-m3', attemptId: 'a2', text: 'Two' });
    feed3({ kind: 'assistantBaseline', sessionId: 'child-m3', attemptId: 'a2', text: 'Two', thinking: 'Th2' });
    feed3({ kind: 'toolCall', sessionId: 'child-m3', callId: 'tc-1', name: 'Read', argumentsText: '{}' });
    feed3({ kind: 'textDelta', sessionId: 'child-m3', attemptId: 'a3', text: 'Three' });
    feed3({ kind: 'thinkingDelta', sessionId: 'child-m3', attemptId: 'a3', text: 'Th3' });
    h3.rt.settleSubagent('child-m3', 'Background subagent child-m3 finished.', 'done');
    const ord3 = readOrdered(h3);
    expect(ord3.map(([k, t]) => [k, t ?? ''])).toEqual([
      ['text', 'One'],
      ['think', 'Th1'],
      ['text', 'Two'],
      ['think', 'Th2'],
      ['tool_call', 'Read'],
      ['text', 'Three'],
      ['think', 'Th3'],
    ]);
  });

  it('Round 3 P1-1 / P1-3：冷 settlement 一次性防迟到 baseline 重放；无 deferredThinking 的尾沿节流正文在收卡 close() 时绝不丢失', () => {
    const readOrdered = (h: ReturnType<typeof createHarness>) => {
      const transcript = h.opens.flatMap((f) => f.content?.progress?.transcript ?? []);
      const bySeq = new Map<number, { kind: string; text?: string }>();
      for (const entry of transcript) bySeq.set(entry.seq, { kind: entry.kind, text: entry.text });
      return [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => [v.kind, v.text]);
    };

    // 1) Round 4 P1-1：按 step/seq/startedAfterSeq 身份持续拦截旧 step（短前缀/二次重放全拦），且不误吞首个同内容新 step
    const h1 = createHarness();
    h1.rt.recordPending({ callId: 'call-c1', label: 'cold', turnId: 2 });
    h1.rt.attachSubagentCatalog('child-c1', 'cold', 'continuable');
    const feed1 = h1.streamListeners.get('child-c1')!;
    feed1({ kind: 'assistantSettled', sessionId: 'child-c1', turn: 1, step: 1, text: 'one', thinking: 'T', seq: 10 });
    feed1({ kind: 'assistantBaseline', sessionId: 'child-c1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 4, text: 'on', thinking: 'T' });
    feed1({ kind: 'assistantBaseline', sessionId: 'child-c1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 4, text: 'one', thinking: 'T' });
    feed1({ kind: 'assistantBaseline', sessionId: 'child-c1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 4, text: 'one', thinking: 'T' });
    h1.rt.settleSubagent('child-c1', 'Background subagent child-c1 finished.', 'done');
    expect(readOrdered(h1)).toEqual([
      ['think', 'T'],
      ['text', 'one'],
    ]);
    // 首个直接到达的同内容新 step（startedAfterSeq >= seq 且 step=2）：绝不误吞
    const h1b = createHarness();
    h1b.rt.recordPending({ callId: 'call-c1b', label: 'cold2', turnId: 2 });
    h1b.rt.attachSubagentCatalog('child-c1b', 'cold2', 'continuable');
    const feed1b = h1b.streamListeners.get('child-c1b')!;
    feed1b({ kind: 'assistantSettled', sessionId: 'child-c1b', turn: 1, step: 1, text: 'one', thinking: 'T', seq: 10 });
    feed1b({ kind: 'assistantBaseline', sessionId: 'child-c1b', attemptId: 'a2', turn: 1, step: 2, startedAfterSeq: 10, revision: 5, text: 'one', thinking: 'T' });
    h1b.rt.settleSubagent('child-c1b', 'Background subagent child-c1b finished.', 'done');
    expect(readOrdered(h1b)).toEqual([
      ['think', 'T'],
      ['text', 'one'],
      ['think', 'T'],
      ['text', 'one'],
    ]);

    // 2) P1-3：无 deferredThinking，连续 textDelta 处于节流尾窗时直接收卡，stream.close() 必须冲刷尾段 'B'；收卡后迟到帧不再补发
    const h2 = createHarness();
    h2.rt.recordPending({ callId: 'call-c2', label: 'tail-close', turnId: 2 });
    h2.rt.attachSubagentCatalog('child-c2', 'tail-close', 'continuable');
    const feed2 = h2.streamListeners.get('child-c2')!;
    feed2({ kind: 'textDelta', sessionId: 'child-c2', attemptId: 'a1', text: 'A' });
    feed2({ kind: 'textDelta', sessionId: 'child-c2', attemptId: 'a1', text: 'B' });
    h2.rt.settleSubagent('child-c2', 'Background subagent child-c2 finished.', 'done');
    feed2({ kind: 'textDelta', sessionId: 'child-c2', attemptId: 'a1', text: 'GHOST' });
    const fullText = readOrdered(h2).filter(([k]) => k === 'text').map(([, t]) => t).join('');
    expect(fullText).toBe('AB');

    // 3) disposeAll 也能安全冲刷尾沿正文与暂存思考
    const h3 = createHarness();
    h3.rt.recordPending({ callId: 'call-c3', label: 'disp', turnId: 2 });
    h3.rt.attachSubagentCatalog('child-c3', 'disp', 'continuable');
    const feed3 = h3.streamListeners.get('child-c3')!;
    feed3({ kind: 'textDelta', sessionId: 'child-c3', attemptId: 'a1', text: 'X' });
    feed3({ kind: 'textDelta', sessionId: 'child-c3', attemptId: 'a1', text: 'Y' });
    feed3({ kind: 'thinkingDelta', sessionId: 'child-c3', attemptId: 'a1', text: 'Z' });
    h3.rt.disposeAll();
    expect(readOrdered(h3)).toEqual([
      ['text', 'XY'],
      ['think', 'Z'],
    ]);

    // 4) Round 5 P1-1 / P1-2：子流同 attempt revision 水位单调不减，且同 step 不同 attemptId 重试放行
    const h4 = createHarness();
    h4.rt.recordPending({ callId: 'call-c4', label: 'rev', turnId: 2 });
    h4.rt.attachSubagentCatalog('child-c4', 'rev', 'continuable');
    const feed4 = h4.streamListeners.get('child-c4')!;
    feed4({ kind: 'assistantBaseline', sessionId: 'child-c4', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 10, text: 'hi', thinking: '' });
    feed4({ kind: 'assistantBaseline', sessionId: 'child-c4', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 5, text: 'hi', thinking: '' });
    feed4({ kind: 'assistantSettled', sessionId: 'child-c4', turn: 1, step: 1, seq: 10, text: 'hi', thinking: '' });
    feed4({ kind: 'assistantBaseline', sessionId: 'child-c4', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 6, text: 'hi', thinking: '' });
    feed4({ kind: 'assistantBaseline', sessionId: 'child-c4', attemptId: 'a2', turn: 1, step: 1, text: 'retry-ok', thinking: '' });
    h4.rt.settleSubagent('child-c4', 'Background subagent child-c4 finished.', 'done');
    expect(readOrdered(h4)).toEqual([
      ['text', 'hiretry-ok'],
    ]);
  });
});
