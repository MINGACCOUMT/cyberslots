import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, EngineId, UnifiedMessage } from '@shared/types';
import { minimalPdf } from '../../../test/helpers/minimalPdf';

const mockInject = vi.hoisted(() => ({
  calls: 0,
}));

vi.mock('./codec', async (importOriginal) => {
  const real = await importOriginal<typeof import('./codec')>();
  const fake = {
    engine: 'opencode' as const,
    capability: { images: true, toolTurns: true, note: 'fake protocol codec for sessionRehome tests' },
    available: () => true,
    inject: async () => {
      mockInject.calls++;
      return {
        turns: 1,
        toolCalls: 0,
        images: 0,
        imagesSkipped: 0,
        skipped: { thinking: 0, turnEnd: 0, system: 0 },
      };
    },
  };
  return {
    ...real,
    codecFor: (engine: EngineId) => (engine === 'opencode' ? fake : real.codecFor(engine)),
  };
});

import { serializeHistory } from './historySeed';
import { estimateNativeTranscriptTokens } from './compactionHistory';
import {
  applyRehomeToMergeNote,
  buildStandaloneRehomeNote,
  buildUnexpectedSeedDowngradeNote,
  formatNativeStatsSummary,
  hasConversationalHistory,
  runNativeHandover,
  runPendingNativeHandover,
  shouldWarnMergeReturnTrimsContext,
  stripPriorHistorySeed,
  type CwdRehomeSessionRef,
  type PendingInjectHost,
} from './sessionRehome';

const tmpDirs: string[] = [];
afterEach(() => {
  mockInject.calls = 0;
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const userMsg = (n: number): UnifiedMessage => ({
  kind: 'user',
  id: `u${n}`,
  turnId: n,
  text: `提问 ${n}`,
  createdAt: n * 10,
});
const textMsg = (n: number, text = `回答 ${n}`): UnifiedMessage => ({
  kind: 'text',
  id: `a${n}`,
  turnId: n,
  text,
  streaming: false,
  createdAt: n * 10 + 1,
});
const toolMsg = (n: number, text: string): UnifiedMessage => ({
  kind: 'tool_call',
  id: `t${n}`,
  turnId: n,
  toolCallId: `tc${n}`,
  title: `命令 ${n}`,
  toolKind: 'bash',
  status: 'completed',
  content: { text },
  createdAt: n * 10 + 2,
});

describe('sessionRehome 纯函数契约', () => {
  it('hasConversationalHistory：仅 system/turn_end 判空，含 user/text/tool_call 判真', () => {
    expect(hasConversationalHistory([])).toBe(false);
    expect(
      hasConversationalHistory([
        { kind: 'system', id: 's1', turnId: -1, text: '公告', createdAt: 1 },
        { kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'end_turn', createdAt: 2 },
      ]),
    ).toBe(false);
    expect(hasConversationalHistory([userMsg(1)])).toBe(true);
  });

  it('stripPriorHistorySeed：剥除旧历史重播种子前缀，保留尾部工作区注记；纯注记原样保留', () => {
    const seed = serializeHistory([userMsg(1), textMsg(1)]);
    expect(stripPriorHistorySeed(`${seed}\n\n本会话已回到源目录：/repo`)).toBe('本会话已回到源目录：/repo');
    expect(stripPriorHistorySeed(seed)).toBeUndefined();
    expect(stripPriorHistorySeed('本会话已迁移到隔离 worktree')).toBe('本会话已迁移到隔离 worktree');
    expect(stripPriorHistorySeed(undefined)).toBeUndefined();
  });

  it('formatNativeStatsSummary：按 capability.images 分流图片子句', () => {
    expect(formatNativeStatsSummary(true, { toolCalls: 53, images: 2, imagesSkipped: 1 }).zh).toBe(
      '53 次工具调用、2 张图片、1 张未内联',
    );
    expect(formatNativeStatsSummary(false, { toolCalls: 4, images: 0, imagesSkipped: 2 }).zh).toBe(
      '4 次工具调用、2 张图片未内联（退化为路径）',
    );
    expect(formatNativeStatsSummary(true, { toolCalls: 2, images: 1, imagesSkipped: 1 }).en).toBe(
      '2 tool calls, 1 images, 1 not inlined',
    );
    expect(formatNativeStatsSummary(false, { toolCalls: 4, images: 0, imagesSkipped: 2 }).en).toBe(
      '4 tool calls, 2 images not inlined (fell back to paths)',
    );
  });

  it('applyRehomeToMergeNote 三档：原生不改主行只补 detail；无损文本标完整同步；裁剪标早期精简且保留多行尾注', () => {
    const base = '✅ 隔离区改动已合并回源仓库（cs/1102-redg → 39df1d38），隔离检出与任务分支已清理。\nℹ 源目录 1 个未提交改动已临时收起，合流后已自动恢复。';

    const tierA = applyRehomeToMergeNote(base, 'omp', {
      kind: 'native',
      turns: 2,
      capImages: true,
      stats: { toolCalls: 53, images: 0, imagesSkipped: 0 },
    });
    expect(tierA.text).toBe(base);
    expect(tierA.detail).toContain('Oh My Pi');
    expect(tierA.detail).toContain('完整迁移 2 轮（53 次工具调用、0 张图片）');

    const tierB = applyRehomeToMergeNote(base, 'pi', {
      kind: 'text-seed',
      stats: {
        text: 'x',
        turns: 2,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 53,
        droppedToolOutputs: 0,
        keptSubagentOutputs: 0,
        compactedDiffOutputs: 0,
      },
    });
    expect(tierB.text).toBe(
      '✅ 隔离区改动已合并回源仓库（cs/1102-redg → 39df1d38），隔离检出与任务分支已清理 · 上下文已完整同步。\nℹ 源目录 1 个未提交改动已临时收起，合流后已自动恢复。',
    );
    expect(tierB.text).not.toContain('⚠');
    expect(tierB.detail).not.toContain('失忆');
    expect(tierB.detail).toContain('全部 2/2 轮');

    const tierC = applyRehomeToMergeNote(base, 'pi', {
      kind: 'text-seed',
      stats: {
        text: 'x',
        turns: 10,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 12,
        droppedToolOutputs: 40,
        keptSubagentOutputs: 1,
        compactedDiffOutputs: 0,
      },
    });
    expect(tierC.text).toContain('· 早期工具输出已精简。');
    expect(tierC.detail).toContain('较早 40 条工具输出仅保留标题行');
    expect(tierC.detail).toContain('磁盘上的文件是当前真实状态');
  });

  it('buildStandaloneRehomeNote：原生/待注入静默；文本种子输出中性 ℹ 单行 + detail，绝不含「未能恢复」', () => {
    expect(
      buildStandaloneRehomeNote('omp', {
        kind: 'native',
        turns: 2,
        capImages: true,
        stats: { toolCalls: 1, images: 0, imagesSkipped: 0 },
      }),
    ).toBeUndefined();
    expect(buildStandaloneRehomeNote('opencode', { kind: 'pending-inject' })).toBeUndefined();

    const note = buildStandaloneRehomeNote('pi', {
      kind: 'text-seed',
      stats: {
        text: 'x',
        turns: 3,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 5,
        droppedToolOutputs: 0,
        keptSubagentOutputs: 0,
        compactedDiffOutputs: 0,
      },
    });
    expect(note?.text).toMatch(/^ℹ 工作目录已切换/);
    expect(note?.text).not.toContain('未能恢复');
    expect(note?.detail).toContain('3/3 轮');
  });

  it('buildUnexpectedSeedDowngradeNote：保留单行 ⚠ 前缀（legacyNotes 守护）并将预算真账放入 detail', () => {
    expect(buildUnexpectedSeedDowngradeNote('omp', undefined, 40_000)).toBeUndefined();
    const note = buildUnexpectedSeedDowngradeNote(
      'omp',
      {
        text: 'x',
        turns: 2,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 53,
        droppedToolOutputs: 0,
        keptSubagentOutputs: 0,
        compactedDiffOutputs: 0,
      },
      524_288,
    )!;
    expect(note.text).toBe('⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续（2/2 轮历史已重播）');
    expect(note.text).not.toContain('524288');
    expect(note.detail).toContain('最近 53 条工具输出原文');
    expect(note.detail).toContain('524288');
    const noteWithDiff = buildUnexpectedSeedDowngradeNote(
      'omp',
      {
        text: 'x',
        turns: 2,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 53,
        droppedToolOutputs: 0,
        keptSubagentOutputs: 0,
        compactedDiffOutputs: 7,
      },
      524_288,
    )!;
    expect(noteWithDiff.detail).toContain('最近 53 条工具输出（含 7 条紧凑 diff）');
    const enRehomeTrim = applyRehomeToMergeNote('✅ Merged.', 'pi', {
      kind: 'text-seed',
      stats: {
        text: 'x',
        turns: 4,
        droppedTurns: 0,
        truncated: false,
        keptToolOutputs: 10,
        droppedToolOutputs: 2,
        keptSubagentOutputs: 0,
        compactedDiffOutputs: 3,
      },
    });
    expect(enRehomeTrim.detail).toContain('含 3 条由快照合成的紧凑 diff');
  });

  it('shouldWarnMergeReturnTrimsContext：仅无 NativeCodec 的 cwd 绑死引擎且超重播预算时告警', () => {
    const bigMsgs = [userMsg(1), textMsg(1), toolMsg(1, 'A'.repeat(25_000)), userMsg(2), textMsg(2), toolMsg(2, 'B'.repeat(25_000))];
    // 有原生 codec（如 omp）→ false
    expect(
      shouldWarnMergeReturnTrimsContext({
        meta: { engine: 'omp', engineSessionId: 'sid' },
        nativeCapable: true,
        messages: bigMsgs,
        budget: 40_000,
      }),
    ).toBe(false);
    // 非 cwd 绑死引擎（如 claude）→ false
    expect(
      shouldWarnMergeReturnTrimsContext({
        meta: { engine: 'claude', engineSessionId: 'sid' },
        nativeCapable: false,
        messages: bigMsgs,
        budget: 40_000,
      }),
    ).toBe(false);
    // 无 codec（如 pi）但装得下预算 → false
    expect(
      shouldWarnMergeReturnTrimsContext({
        meta: { engine: 'pi', engineSessionId: 'sid' },
        nativeCapable: false,
        messages: [userMsg(1), textMsg(1), toolMsg(1, 'ok')],
        budget: 40_000,
      }),
    ).toBe(false);
    // 无 codec（如 pi）且工具输出超出预算 → true
    expect(
      shouldWarnMergeReturnTrimsContext({
        meta: { engine: 'pi', engineSessionId: 'sid' },
        nativeCapable: false,
        messages: bigMsgs,
        budget: 40_000,
      }),
    ).toBe(true);
  });

  it('truncated-only 种子不得误报成工具输出裁剪，unverifiedNative 必须保留重复上下文警示', () => {
    const truncated = {
      text: 'x',
      turns: 2,
      droppedTurns: 0,
      truncated: true,
      keptToolOutputs: 4,
      droppedToolOutputs: 0,
      keptSubagentOutputs: 0,
      compactedDiffOutputs: 0,
    };
    const merged = applyRehomeToMergeNote('✅ 已合并。', 'pi', { kind: 'text-seed', stats: truncated });
    expect(merged.text).toContain('· 上下文尾部已截断。');
    const standalone = buildStandaloneRehomeNote('pi', { kind: 'text-seed', stats: truncated })!;
    expect(standalone.text).toContain('上下文尾部已截断');
    const unexpected = buildUnexpectedSeedDowngradeNote('pi', truncated, 40_000)!;
    expect(unexpected.text).toContain('上下文尾部已截断');

    const unverified = applyRehomeToMergeNote('✅ 已合并。', 'opencode', {
      kind: 'text-seed',
      stats: { ...truncated, truncated: false },
      unverifiedNative: true,
    });
    expect(unverified.detail).toContain('原生导入未能核实');
    expect(unverified.detail).toContain('可能已收到部分历史');
  });

  it('shouldWarnMergeReturnTrimsContext：无引擎会话或无对话历史直接短路', () => {
    expect(shouldWarnMergeReturnTrimsContext({
      meta: { engine: 'pi', engineSessionId: undefined },
      nativeCapable: false,
      messages: [userMsg(1)],
      budget: 40_000,
    })).toBe(false);
    expect(shouldWarnMergeReturnTrimsContext({
      meta: { engine: 'pi', engineSessionId: 'sid' },
      nativeCapable: false,
      messages: [{ kind: 'system', id: 's', turnId: -1, text: '公告', createdAt: 1 }],
      budget: 40_000,
    })).toBe(false);
  });
});

describe('runPendingNativeHandover：文档提取后复闸（含预留带）与 branchSeedTokens 回写', () => {
  function makePdfHistory(text: string): { messages: UnifiedMessage[]; pdfPath: string } {
    const dir = mkdtempSync(join(tmpdir(), 'rehome-pdf-'));
    tmpDirs.push(dir);
    const pdfPath = join(dir, 'doc.pdf');
    writeFileSync(pdfPath, minimalPdf(text));
    return {
      pdfPath,
      messages: [
        {
          kind: 'user',
          id: 'u1',
          turnId: 1,
          text: 'Please summarize this document.',
          attachments: [pdfPath],
          createdAt: 1,
        },
      ],
    };
  }

  function makeHost(messages: UnifiedMessage[], maxWindow?: number) {
    let fallbackCount = 0;
    let clearedCache = 0;
    const host: PendingInjectHost = {
      settings: () => ({} as AppSettings),
      effectiveModelId: (_sid, meta) => meta.modelId,
      getMessages: () => messages,
      lookupSessionMeta: () => undefined,
      persistMetas: () => {},
      seedHistoryFor: async () => {
        fallbackCount++;
        return { wrote: true };
      },
      appendSystemNote: async () => {},
      patchNoteById: () => undefined,
      dropPendingHandoverReceipt: () => {},
      setCompletedHandoverReceipt: () => {},
      clearUsageSeedCache: () => {
        clearedCache++;
      },
      forward: () => {},
      closeSession: async () => {},
      patchDividerDetail: () => undefined,
      documentNativeExtensions: () => new Set<string>(),
      adapterModelDocumentExtensions: () => undefined,
      nativeInjectTransport: () => ({}),
      maxAvailableContextWindow: async () => maxWindow,
    };
    return { host, getFallbackCount: () => fallbackCount, getClearedCache: () => clearedCache };
  }

  it('preTokens 已在预留带 (0.75W, W] 且文档提取后仍处预留带时，必须回落文本种子而非继续注入', async () => {
    const { messages } = makePdfHistory('Reserve band extra text line. '.repeat(8));
    const preTokens = estimateNativeTranscriptTokens(messages, 'opencode');
    // 选取 W 使 preTokens 落在 (0.75W, W]，且提取 PDF 后 postTokens 仍落在 (0.75W, W]
    const win = Math.ceil(preTokens / 0.78);
    // 确保 PDF 文本提取后确实增加了 token 但未突破 W
    const { host, getFallbackCount } = makeHost(messages, win * 2);
    const s: CwdRehomeSessionRef = {
      meta: {
        id: 's-reserve',
        engine: 'opencode',
        cwd: '/repo',
        modelId: 'm1',
        engineSessionId: 'eng-1',
        nativeHandoverPending: 'opencode',
        contextWindow: win,
        branchSeedTokens: preTokens,
        chatMode: 'work',
        permissionMode: 'default',
        planMode: false,
        title: 't',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      },
    };

    await runPendingNativeHandover(host, s);
    expect(mockInject.calls).toBe(0);
    expect(getFallbackCount()).toBe(1);
  });

  it('文档提取后仍装得下 usable 窗口时正常注入，并回写 branchSeedTokens 为 postTokens', async () => {
    const { messages } = makePdfHistory('Extracted handbook paragraph. '.repeat(40));
    const preTokens = estimateNativeTranscriptTokens(messages, 'opencode');
    const { host, getFallbackCount, getClearedCache } = makeHost(messages);
    const s: CwdRehomeSessionRef = {
      meta: {
        id: 's-update-tokens',
        engine: 'opencode',
        cwd: '/repo',
        modelId: 'm1',
        engineSessionId: 'eng-2',
        nativeHandoverPending: 'opencode',
        contextWindow: 100_000,
        branchSeedTokens: preTokens,
        chatMode: 'work',
        permissionMode: 'default',
        planMode: false,
        title: 't',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      },
    };

    await runPendingNativeHandover(host, s);
    expect(getFallbackCount()).toBe(0);
    expect(mockInject.calls).toBe(1);
    expect(s.meta.branchSeedTokens).toBeGreaterThan(preTokens);
    expect(getClearedCache()).toBe(1);
  });

  it('文档提取后真超窗 (> W) 且无更大可用模型时，必须回落文本种子', async () => {
    const { messages } = makePdfHistory('Overflow document payload line. '.repeat(120));
    const preTokens = estimateNativeTranscriptTokens(messages, 'opencode');
    const win = preTokens + 150;
    const { host, getFallbackCount } = makeHost(messages, win);
    const s: CwdRehomeSessionRef = {
      meta: {
        id: 's-over-doc',
        engine: 'opencode',
        cwd: '/repo',
        modelId: 'm1',
        engineSessionId: 'eng-3',
        nativeHandoverPending: 'opencode',
        contextWindow: win,
        branchSeedTokens: preTokens,
        chatMode: 'work',
        permissionMode: 'default',
        planMode: false,
        title: 't',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      },
    };

    await runPendingNativeHandover(host, s);
    expect(mockInject.calls).toBe(0);
    expect(getFallbackCount()).toBe(1);
  });

  it('runNativeHandover 透传 session 显式绑定的 modelProvider 到 NativeCodecContext', () => {
    let capturedProvider: string | undefined;
    const out = runNativeHandover(
      {
        engine: 'codex',
        capability: { images: false, toolTurns: true, note: 'test' },
        available: () => true,
        encode: (_msgs, ctx) => {
          capturedProvider = ctx.modelProvider;
          return {
            artifact: '{}',
            stats: { turns: 1, toolCalls: 0, images: 0, imagesSkipped: 0, skipped: { thinking: 0, turnEnd: 0, system: 0 } },
          };
        },
        materialize: () => '/tmp/fake.jsonl',
      },
      '/repo',
      'deepseek-chat',
      [userMsg(1), textMsg(1)],
      undefined,
      undefined,
      'deepseek',
    );
    expect(out).toBeDefined();
    expect(capturedProvider).toBe('deepseek');
  });
});
