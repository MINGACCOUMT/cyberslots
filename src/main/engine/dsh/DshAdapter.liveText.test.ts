/**
 * DshAdapter 实时文本台账单测 —— 0.1.3 起正文/思考走进程内 assistant-stream
 * 帧，step 级 assistant/message 只作丢档兜底：
 *  - 实时增量直通 text.delta/thinking.delta，settlement 不重复补发；
 *  - 断线基线按 attempt 与前缀比对只补缺口（换 attempt = 整段补发）；
 *  - 全程没收到实时帧的 step，settlement 补发全文一次；
 *  - usage 实时帧优先，settlement 只在没报过时兜底（不重复计费）。
 * 直灌归一化事件驱动（回合经 turnStart 合成包络打开），不起进程、不打桩。
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { DshNormalizedEvent } from './protocol';
import type { EngineEvent, PermissionMode } from '@shared/types';
import { DshAdapter } from './DshAdapter';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
interface Harness {
  adapter: DshAdapter;
  events: EngineEvent[];
  feed: (evt: DshNormalizedEvent) => void;
}

const adapters: DshAdapter[] = [];

function makeAdapter(): Harness {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new FakeDshHost(),
    (e) => events.push(e),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    adapter,
    events,
    feed: (evt) => seam.onEvent(evt),
  };
}

/** 打开一个在途回合（引擎自发包络）。 */
function openTurn(h: Harness): void {
  h.feed({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
}

/** 本端累计显示的正文/思考（按 emit 顺序拼接）。 */
function shown(h: Harness, kind: 'text.delta' | 'thinking.delta'): string {
  return h.events
    .filter((e) => e.type === kind)
    .map((e) => (e as { text?: string }).text ?? '')
    .join('');
}

const textDelta = (text: string, attemptId?: string): DshNormalizedEvent => ({ kind: 'textDelta', sessionId: 'ses1', text, attemptId });
const thinkingDelta = (text: string, attemptId?: string): DshNormalizedEvent => ({ kind: 'thinkingDelta', sessionId: 'ses1', text, attemptId });
const baseline = (text: string, thinking: string, attemptId?: string): DshNormalizedEvent => ({ kind: 'assistantBaseline', sessionId: 'ses1', text, thinking, attemptId });
const settled = (text: string, thinking = ''): DshNormalizedEvent => ({
  kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, text, thinking,
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
});

describe('DshAdapter 实时文本台账', () => {
  it('实时增量直通，settlement 不重复补发', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('Hel', 'a1'));
    h.feed(textDelta('lo', 'a1'));
    h.feed(thinkingDelta('think', 'a1'));
    h.feed(settled('Hello', 'think'));
    expect(shown(h, 'text.delta')).toBe('Hello');
    expect(shown(h, 'thinking.delta')).toBe('think');
  });

  it('断线基线只补缺口（同 attempt 前缀比对）', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('Hel', 'a1'));
    h.feed(baseline('Hello world', '', 'a1'));
    expect(shown(h, 'text.delta')).toBe('Hello world');
  });

  it('断线期新开的 attempt：基线整段补发', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('old ', 'a0'));
    h.feed(baseline('new answer', '', 'a1'));
    expect(shown(h, 'text.delta')).toBe('old new answer');
  });

  it('重连补档：settlement 先于清账基线处理，不重复补发已显示文本', () => {
    const h = makeAdapter();
    // 首次快照 = 建立 seq 台账（首订阅不回放历史）。
    h.feed({ kind: 'followSnapshot', sessionId: 'ses1', cursor: 3, events: [] });
    openTurn(h);
    h.feed(textDelta('Hello', 'a1'));
    // 断线重连快照：records 补档（settlement）在前，无活跃 attempt 的基线在后清账。
    h.feed({
      kind: 'followSnapshot',
      sessionId: 'ses1',
      cursor: 9,
      events: [
        { kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, text: 'Hello', thinking: '', seq: 9 },
        { kind: 'assistantBaseline', sessionId: 'ses1', text: '', thinking: '' },
      ],
    });
    expect(shown(h, 'text.delta')).toBe('Hello');
  });

  it('全程无实时帧的 step：settlement 补发全文一次', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(settled('answer'));
    h.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 2, text: 'again', thinking: '' });
    expect(shown(h, 'text.delta')).toBe('answeragain');
    expect(h.events.filter((e) => e.type === 'text.delta')).toHaveLength(2);
  });

  it('断线重连基线同时带 thinking 与 text 时，先发 thinking.delta 再发 text.delta（不截断首段回复）', () => {
    const h = makeAdapter();
    openTurn(h);
    // 复现 Bing 会话现场：WS 断连期间已完成 reasoning 并流出了首段正文，重连后基线补发再接续正文尾段
    h.feed(baseline('两件事的结果不同：\n\n**1. 内置浏览器搜索：成功**', 'Both attempts failed upstream.', 'a1'));
    h.feed(textDelta(' ✅\n- 完成', 'a1'));
    const kinds = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }> =>
        e.type === 'text.delta' || e.type === 'thinking.delta')
      .map((e) => [e.type, e.text]);
    expect(kinds).toEqual([
      ['thinking.delta', 'Both attempts failed upstream.'],
      ['text.delta', '两件事的结果不同：\n\n**1. 内置浏览器搜索：成功**'],
      ['text.delta', ' ✅\n- 完成'],
    ]);
  });

  it('冷兜底 assistantSettled 同时带 thinking 与 text 时，先发 thinking.delta 再发 text.delta', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(settled('最终回复', '先思考'));
    const kinds = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }> =>
        e.type === 'text.delta' || e.type === 'thinking.delta')
      .map((e) => [e.type, e.text]);
    expect(kinds).toEqual([
      ['thinking.delta', '先思考'],
      ['text.delta', '最终回复'],
    ]);
  });

  it('P1-1：已有正文后到达 late thinking（基线或直发）暂存到 attempt 收口冲刷，绝不插进正文中间', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('正文1', 'a1'));
    h.feed(baseline('正文1正文2', '思考1', 'a1'));
    h.feed(textDelta('正文3', 'a1'));
    h.feed(settled('正文1正文2正文3', '思考1'));
    const kinds = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }> =>
        e.type === 'text.delta' || e.type === 'thinking.delta')
      .map((e) => [e.type, e.text]);
    expect(kinds).toEqual([
      ['text.delta', '正文1'],
      ['text.delta', '正文2'],
      ['text.delta', '正文3'],
      ['thinking.delta', '思考1'],
    ]);

    // 直发 late thinkingDelta 也不得拆段正文
    const h2 = makeAdapter();
    openTurn(h2);
    h2.feed(textDelta('A', 'a1'));
    h2.feed(thinkingDelta('T', 'a1'));
    h2.feed(textDelta('B', 'a1'));
    h2.feed(settled('AB', 'T'));
    const kinds2 = h2.events
      .filter((e): e is Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }> =>
        e.type === 'text.delta' || e.type === 'thinking.delta')
      .map((e) => [e.type, e.text]);
    expect(kinds2).toEqual([
      ['text.delta', 'A'],
      ['text.delta', 'B'],
      ['thinking.delta', 'T'],
    ]);

    // 无 assistantSettled 直达 turnEnd 时，暂存思考仍冲刷不丢失
    const h3 = makeAdapter();
    openTurn(h3);
    h3.feed(textDelta('X', 'a1'));
    h3.feed(baseline('XY', 'LateT', 'a1'));
    h3.feed({ kind: 'turnEnd', sessionId: 'ses1', turn: 1, reason: 'completed' });
    const kinds3 = h3.events
      .filter((e): e is Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }> =>
        e.type === 'text.delta' || e.type === 'thinking.delta')
      .map((e) => [e.type, e.text]);
    expect(kinds3).toEqual([
      ['text.delta', 'X'],
      ['text.delta', 'Y'],
      ['thinking.delta', 'LateT'],
    ]);

    // 切换 attempt 时先冲刷旧 attempt 的暂存思考
    const h4 = makeAdapter();
    openTurn(h4);
    h4.feed(textDelta('A', 'a1'));
    h4.feed(baseline('AB', 'T1', 'a1'));
    h4.feed(baseline('C', 'T2', 'a2'));
    const kinds4 = h4.events
      .filter((e): e is Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }> =>
        e.type === 'text.delta' || e.type === 'thinking.delta')
      .map((e) => [e.type, e.text]);
    expect(kinds4).toEqual([
      ['text.delta', 'A'],
      ['text.delta', 'B'],
      ['thinking.delta', 'T1'],
      ['thinking.delta', 'T2'],
      ['text.delta', 'C'],
    ]);
  });

  it('P2-1：非前缀失配（回退/分叉）不覆盖原台账，不重复追加也不误拼后续内容', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('abcdef', 'a1'));
    // 过期短前缀：忽略且不回退台账
    h.feed(baseline('abc', '', 'a1'));
    h.feed(baseline('abcdef', '', 'a1'));
    expect(shown(h, 'text.delta')).toBe('abcdef');
    // 真分叉：冻结本 attempt 增量修复
    h.feed(baseline('xyz', '', 'a1'));
    h.feed(baseline('abcdefg', '', 'a1'));
    expect(shown(h, 'text.delta')).toBe('abcdef');
    // 新 attempt 自动恢复
    h.feed(baseline('fresh', 'think', 'a2'));
    expect(shown(h, 'text.delta')).toBe('abcdeffresh');
    expect(shown(h, 'thinking.delta')).toBe('think');
  });

  it('Round 2 P1-1：live step 1 收口后清除 liveAttempt，step 2/3 冷兜底不被吞且过期同 attempt 基线不重放', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('one', 'a1'));
    h.feed(settled('one', ''));
    // 收口后迟到的同 attempt 基线必须忽略，不得重开或补发
    h.feed(baseline('one', 'stale-th', 'a1'));
    h.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 2, text: 'two', thinking: 'th2' });
    h.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 3, text: 'three', thinking: '' });
    const kinds = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }> =>
        e.type === 'text.delta' || e.type === 'thinking.delta')
      .map((e) => [e.type, e.text]);
    expect(kinds).toEqual([
      ['text.delta', 'one'],
      ['thinking.delta', 'th2'],
      ['text.delta', 'two'],
      ['text.delta', 'three'],
    ]);
  });

  it('Round 2 P2-1 与 deferred 边界：重复基线/后接 thinkingDelta/无 attemptId 思考均不插段不重复，mismatchFrozen 与 cancel 行为正确', async () => {
    const readDeltas = (h: Harness) =>
      h.events
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }> =>
          e.type === 'text.delta' || e.type === 'thinking.delta')
        .map((e) => [e.type, e.text]);

    // 1) deferred 期间重复 baseline + 后接直接 thinkingDelta
    const h1 = makeAdapter();
    openTurn(h1);
    h1.feed(textDelta('A', 'a1'));
    h1.feed(baseline('AB', 'T1', 'a1'));
    h1.feed(baseline('AB', 'T1', 'a1'));
    h1.feed(thinkingDelta('T2', 'a1'));
    h1.feed(textDelta('C', 'a1'));
    h1.feed(settled('ABC', 'T1T2'));
    expect(readDeltas(h1)).toEqual([
      ['text.delta', 'A'],
      ['text.delta', 'B'],
      ['text.delta', 'C'],
      ['thinking.delta', 'T1T2'],
    ]);

    // 2) 缺 attemptId 的 late thinkingDelta 遇到活跃 attempt 时仍暂存且 settlement 不重复
    const h2 = makeAdapter();
    openTurn(h2);
    h2.feed(textDelta('A', 'a1'));
    h2.feed(thinkingDelta('T'));
    h2.feed(textDelta('B', 'a1'));
    h2.feed(settled('AB', 'T'));
    expect(readDeltas(h2)).toEqual([
      ['text.delta', 'A'],
      ['text.delta', 'B'],
      ['thinking.delta', 'T'],
    ]);

    // 3) mismatchFrozen 期间不追加分叉正文/思考；收口时已暂存思考仅冲刷一次
    const h3 = makeAdapter();
    openTurn(h3);
    h3.feed(textDelta('AB', 'a1'));
    h3.feed(baseline('AB', 'T1', 'a1'));
    h3.feed(baseline('XYZ', 'T2', 'a1'));
    h3.feed(baseline('ABC', 'T1T2T3', 'a1'));
    h3.feed(settled('ABC', 'T1T2T3'));
    expect(readDeltas(h3)).toEqual([
      ['text.delta', 'AB'],
      ['thinking.delta', 'T1'],
    ]);

    // 4) cancel 后暂存思考按设计丢弃不发出
    const h4 = makeAdapter();
    dshAdapterSeam(h4.adapter).setSessionID('ses1');
    openTurn(h4);
    h4.feed(textDelta('A', 'a1'));
    h4.feed(baseline('AB', 'LateT', 'a1'));
    await h4.adapter.cancel();
    h4.feed({ kind: 'turnEnd', sessionId: 'ses1', turn: 1, reason: 'aborted' });
    expect(readDeltas(h4)).toEqual([
      ['text.delta', 'A'],
      ['text.delta', 'B'],
    ]);
  });

  it('Round 3 P1-1 / P1-2 / P2-1 / P2-2：冷收口一次性指纹、错位 turn 不误收口/不吞 liveUsageSeen、纯无 ID 流与 baseline-only 重试', () => {
    const readDeltas = (h: Harness) =>
      h.events
        .filter((e): e is Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }> =>
          e.type === 'text.delta' || e.type === 'thinking.delta')
        .map((e) => [e.type, e.text]);

    // 1) Round 4 P1-1：按 step/seq/startedAfterSeq 身份持续拦截旧 step（短前缀/二次重放全拦），且不误吞首个同内容新 step
    const h1 = makeAdapter();
    openTurn(h1);
    h1.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, seq: 10, text: 'one', thinking: 'T' });
    // 短前缀 → 完整 → 再次完整（全部持续拦截）
    h1.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 4, text: 'on', thinking: 'T' });
    h1.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 4, text: 'one', thinking: 'T' });
    h1.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 4, text: 'one', thinking: 'T' });
    expect(readDeltas(h1)).toEqual([
      ['thinking.delta', 'T'],
      ['text.delta', 'one'],
    ]);
    // 首个直接到达的同内容新 step（startedAfterSeq >= seq 且 step=2）：绝不误吞
    const h1b = makeAdapter();
    openTurn(h1b);
    h1b.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, seq: 10, text: 'one', thinking: 'T' });
    h1b.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a2', turn: 1, step: 2, startedAfterSeq: 10, revision: 5, text: 'one', thinking: 'T' });
    expect(readDeltas(h1b)).toEqual([
      ['thinking.delta', 'T'],
      ['text.delta', 'one'],
      ['thinking.delta', 'T'],
      ['text.delta', 'one'],
    ]);

    // 2) P1-2：live 正文期间错位 turn=99 的空/非空 settlement 不得误收口或污染当前 attempt，且不消耗 liveUsageSeen
    const h2 = makeAdapter();
    openTurn(h2);
    h2.feed(textDelta('Hello', 'a1'));
    h2.feed({ kind: 'usage', sessionId: 'ses1', usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 } });
    h2.feed({
      kind: 'assistantSettled', sessionId: 'ses1', turn: 99, step: 1, text: '', thinking: '',
      usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    });
    h2.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 99, step: 2, text: 'OTHER', thinking: 'BAD' });
    h2.feed({
      kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, text: 'Hello', thinking: '',
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    });
    expect(readDeltas(h2)).toEqual([['text.delta', 'Hello']]);
    expect(h2.adapter.snapshotInFlightUsage()).toMatchObject({ apiCalls: 1, inputTokens: 10, outputTokens: 2 });
    expect(h2.adapter.takeBackgroundUsage()).toMatchObject({ apiCalls: 1, inputTokens: 100, outputTokens: 10 });

    // 3) P2-1：从空状态开始的纯无 attemptId 流也建匿名账，不重复且 late thinking 仍暂存
    const h3 = makeAdapter();
    openTurn(h3);
    h3.feed(textDelta('A'));
    h3.feed(thinkingDelta('T'));
    h3.feed(textDelta('B'));
    h3.feed(settled('AB', 'T'));
    expect(readDeltas(h3)).toEqual([
      ['text.delta', 'A'],
      ['text.delta', 'B'],
      ['thinking.delta', 'T'],
    ]);

    // 4) P2-2：同 attemptId 收口后，同正文迟到 baseline 忽略，携带新/更长正文的 baseline-only 重试放行
    const h4 = makeAdapter();
    openTurn(h4);
    h4.feed(textDelta('one', 'a1'));
    h4.feed(settled('one', ''));
    h4.feed(baseline('one', 'stale-th', 'a1'));
    h4.feed(baseline('one retry', '', 'a1'));
    expect(readDeltas(h4)).toEqual([
      ['text.delta', 'one'],
      ['text.delta', 'one retry'],
    ]);

    // 5) settlement 同时补 textTail 与冲刷 deferredThinking 时，必须先补齐 textTail 再冲刷思考（不拆段）
    const h5 = makeAdapter();
    openTurn(h5);
    h5.feed(textDelta('A', 'a1'));
    h5.feed(baseline('A', 'T1', 'a1'));
    h5.feed(settled('AB', 'T1T2'));
    expect(readDeltas(h5)).toEqual([
      ['text.delta', 'A'],
      ['text.delta', 'B'],
      ['thinking.delta', 'T1T2'],
    ]);

    // 6) Round 4 P2-1：带 revision 的同 attemptId 收口后，同 revision 迟到重放拦截，更高 revision 同正文新思考重试放行
    const h6 = makeAdapter();
    openTurn(h6);
    h6.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 4, text: 'one', thinking: 'old' });
    h6.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, seq: 10, text: 'one', thinking: 'old' });
    h6.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 4, text: 'one', thinking: 'stale' });
    h6.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 5, text: 'one', thinking: 'new' });
    expect(readDeltas(h6)).toEqual([
      ['thinking.delta', 'old'],
      ['text.delta', 'one'],
      ['thinking.delta', 'new'],
      ['text.delta', 'one'],
    ]);

    // 7) Round 5 P1-1 / P1-2 / P2-1：同 attempt revision 单调不减、同 step 新 attemptId 放行、混合元数据 seq/step 优先于文本回退
    const h7 = makeAdapter();
    openTurn(h7);
    h7.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 10, text: 'hi', thinking: '' });
    // 迟到低 revision=5 不得回写水位 10
    h7.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 5, text: 'hi', thinking: '' });
    h7.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, seq: 10, text: 'hi', thinking: '' });
    // 旧 revision=6 必须仍被 10 拦截
    h7.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 6, text: 'hi', thinking: '' });
    // P1-2：同 turn/step 不同 attemptId（无 revision/startedAfterSeq）必须按新重试放行；且新 attempt revision 从 1 重计不受 10 污染
    h7.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a2', turn: 1, step: 1, text: 'retry-ok', thinking: '' });
    h7.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a3', turn: 1, step: 2, startedAfterSeq: 10, revision: 1, text: 'reset-rev', thinking: '' });
    h7.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 2, seq: 15, text: 'reset-rev', thinking: '' });
    // 若 a3 未重置 revision（误留 10），同 a3 revision=2 会被错误拦截
    h7.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a3', turn: 1, step: 2, startedAfterSeq: 10, revision: 2, text: 'reset-rev', thinking: 'new-th' });
    expect(readDeltas(h7)).toEqual([
      ['text.delta', 'hi'],
      ['text.delta', 'retry-ok'],
      ['text.delta', 'reset-rev'],
      ['thinking.delta', 'new-th'],
      ['text.delta', 'reset-rev'],
    ]);

    const h8 = makeAdapter();
    openTurn(h8);
    h8.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 5, revision: 4, text: 'same', thinking: '' });
    h8.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, seq: 10, text: 'same', thinking: '' });
    // P2-1：同 attemptId 缺 revision，但 startedAfterSeq=10 >= seq=10 且 step=2 → 放行而非被文本回退抢先拦截
    h8.feed({ kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', turn: 1, step: 2, startedAfterSeq: 10, text: 'same', thinking: '' });
    expect(readDeltas(h8)).toEqual([
      ['text.delta', 'same'],
      ['text.delta', 'same'],
    ]);
  });

  it('新回合清账：服务端重启后 attemptId 重号也不沿用旧账', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('Hello', 'a1'));
    expect(shown(h, 'text.delta')).toBe('Hello');
    // 回合收尾后再开新回合（服务端 attempt 计数从 1 重来）：台账随之清空。
    h.feed({ kind: 'turnEnd', sessionId: 'ses1', turn: 1, reason: 'completed' });
    h.feed({ kind: 'turnStart', sessionId: 'ses1', turn: 2 });
    h.feed(baseline('Fresh answer', '', 'a1'));
    expect(shown(h, 'text.delta')).toBe('HelloFresh answer');
  });
  it('usage 实时优先：settlement 的 usage 只在没报过时兜底', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'usage', sessionId: 'ses1', usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 } });
    expect(h.adapter.snapshotInFlightUsage()).toMatchObject({ apiCalls: 1, inputTokens: 10, outputTokens: 2 });
    // 同一 step 的 settlement 复述计量：不重复入账。
    h.feed({
      kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, text: '', thinking: '',
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    });
    expect(h.adapter.snapshotInFlightUsage()).toMatchObject({ apiCalls: 1 });
    // 下一 step 实时帧丢档：settlement 兜底入账。
    h.feed({
      kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 2, text: '', thinking: '',
      usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    });
    expect(h.adapter.snapshotInFlightUsage()).toMatchObject({ apiCalls: 2, inputTokens: 15, outputTokens: 3 });
  });
});
// ------------------------------------------------------- 命令卡标题展示清洗

describe('DshAdapter 命令卡标题（展示清洗）', () => {
  it('引擎把整条命令行当工具名时，卡标题剥掉 shell 包装', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({
      kind: 'toolCall',
      sessionId: 'ses1',
      callId: 'c1',
      name: 'powershell -NoProfile -Command "Get-Process -Id 7188 | Select-Object Id,ProcessName"',
      argumentsText: '{}',
    });
    const card = h.events.find((e) => e.type === 'tool.upsert');
    expect(card?.title).toBe('Get-Process -Id 7188 | Select-Object Id,ProcessName');
  });

  it('非命令形态的工具名原样保留（如程序名 pwsh / Read）', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c2', name: 'pwsh', argumentsText: '{}' });
    expect(h.events.find((e) => e.type === 'tool.upsert')?.title).toBe('pwsh');
  });
});

describe('DshAdapter 命令卡标题（引擎执行包装解包）', () => {
  it('工具名只是解释器名 → 从 Invoke-Expression 包装里取真正的命令当标签', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({
      kind: 'toolCall',
      sessionId: 'ses1',
      callId: 'c-pwsh',
      name: 'pwsh',
      // 逐字取自本机 store 的真实参数文本（引号带反斜杠转义）。
      argumentsText: `'; $LASTEXITCODE = $null; $__s = 1; try { Invoke-Expression \\"Get-ChildItem -Force | Select-Object Mode,Name\\"; $__ok = $? } finally {}`,
    });
    const card = h.events.find((e) => e.type === 'tool.upsert') as { title?: string; content?: { command?: string } } | undefined;
    expect(card?.title).toBe('Get-ChildItem -Force | Select-Object Mode,Name');
    expect(card?.content?.command).toContain('Invoke-Expression'); // 原始参数全文可查
  });

  it('非命令名带参数 → 走 content.text（command 契约只属 execute 卡），且从 JSON 参数提取展示目标 title', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-read', name: 'Read', argumentsText: '{"path":"a.ts"}' });
    const card = h.events.find((e) => e.type === 'tool.upsert') as { title?: string; content?: { text?: string; command?: string } } | undefined;
    expect(card?.title).toBe('a.ts');
    expect(card?.content?.text).toBe('{"path":"a.ts"}');
    expect(card?.content?.command).toBeUndefined(); // 非 execute 不产 command
  });

  it('glob / grep / bash 的 JSON 参数提取 pattern 或 command 作为卡标题，不再退化为裸工具名', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-glob', name: 'glob', argumentsText: '{"pattern":"src/**/*.ts"}' });
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-bash', name: 'bash', argumentsText: '{"command":"git status -s"}' });
    const cards = h.events.filter((e) => e.type === 'tool.upsert') as Array<{ toolCallId?: string; title?: string }>;
    expect(cards.find((c) => c.toolCallId === 'c-glob')?.title).toBe('src/**/*.ts');
    expect(cards.find((c) => c.toolCallId === 'c-bash')?.title).toBe('git status -s');
  });

  it('超长参数按 20KB 剪断（command 与 text 同口径）', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-long', name: 'pwsh', argumentsText: 'x'.repeat(25_000) });
    const card = h.events.find((e) => e.type === 'tool.upsert') as { content?: { command?: string } } | undefined;
    expect(card?.content?.command?.length).toBe(20_000);
  });

  it('工具名已是整条命令行 / 无包装 → 标签照旧（不臆测）', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-cmd', name: 'git status -s', argumentsText: '' });
    expect((h.events.find((e) => e.type === 'tool.upsert') as { title?: string }).title).toBe('git status -s');

    const h2 = makeAdapter();
    openTurn(h2);
    h2.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-bare', name: 'pwsh', argumentsText: 'echo hi' });
    expect((h2.events.find((e) => e.type === 'tool.upsert') as { title?: string }).title).toBe('pwsh');
  });
});
