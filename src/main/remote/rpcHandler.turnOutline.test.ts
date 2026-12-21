import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { UnifiedMessage } from '@shared/types';
import { RpcHandler } from './rpcHandler';

function makeHandler(messagesBySession: Record<string, UnifiedMessage[]>): RpcHandler {
  const deps = {
    sessions: {
      list: () => [
        { id: 's-open', archived: false },
        { id: 's-arch', archived: true },
        { id: 's-side', sidechat: true, parentId: 's-open', forkSeedCount: 2 },
        { id: 's-fork', parentId: 's-open', forkSeedCount: 2 },
        { id: 's-chained', parentId: 's-fork', chained: true, forkSeedCount: 2 },
        { id: 's-race', raceId: 'race-1' },
      ],
      getMessages: (id: string) => messagesBySession[id] ?? [],
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  return new RpcHandler(deps);
}

const SAMPLE_MSGS: UnifiedMessage[] = [
  { kind: 'user', id: 'u-1', turnId: 1, text: '第一轮问题', createdAt: 10 } as UnifiedMessage,
  { kind: 'text', id: 't-1', turnId: 1, text: '# 结论一\n这里是第一轮回答正文。', streaming: false, createdAt: 11 } as UnifiedMessage,
  { kind: 'user', id: 'u-2', turnId: 2, text: '第二轮追问', createdAt: 20 } as UnifiedMessage,
  { kind: 'text', id: 't-2', turnId: 2, text: '第二轮纯文本回复', streaming: false, createdAt: 21 } as UnifiedMessage,
];

describe('RpcHandler · session.getTurnOutline', () => {
  it('返回全量历史回合摘要与全局消息下标（正常会话与已归档会话均放行）', async () => {
    const handler = makeHandler({ 's-open': SAMPLE_MSGS, 's-arch': SAMPLE_MSGS });

    const openRes = await handler.handle('session.getTurnOutline', { sessionId: 's-open' }, { deviceId: 'd1', authed: true } as never);
    expect(openRes).toEqual({
      totalMessages: 4,
      items: [
        {
          id: 'u-1',
          turnIndex: 0,
          msgIndex: 0,
          question: '第一轮问题',
          heading: '结论一',
          snippet: '这里是第一轮回答正文。',
        },
        {
          id: 'u-2',
          turnIndex: 1,
          msgIndex: 2,
          question: '第二轮追问',
          snippet: '第二轮纯文本回复',
        },
      ],
    });

    const archRes = await handler.handle('session.getTurnOutline', { sessionId: 's-arch' }, { deviceId: 'd1', authed: true } as never);
    expect(archRes).toEqual(openRes);
  });

  it('sidechat 分支自动跳过 forkSeedCount 种子历史，且保留真实全局 msgIndex', async () => {
    const handler = makeHandler({ 's-side': SAMPLE_MSGS });
    const res = await handler.handle('session.getTurnOutline', { sessionId: 's-side' }, { deviceId: 'd1', authed: true } as never);
    expect(res).toEqual({
      totalMessages: 4,
      items: [
        {
          id: 'u-2',
          turnIndex: 0,
          msgIndex: 2,
          question: '第二轮追问',
          snippet: '第二轮纯文本回复',
        },
      ],
    });
  });

  it('普通 fork 与切引擎派生会话（非 sidechat）保留 forkSeedCount 之前的全部回合目录', async () => {
    const handler = makeHandler({ 's-open': SAMPLE_MSGS, 's-fork': SAMPLE_MSGS, 's-chained': SAMPLE_MSGS });
    const openRes = await handler.handle('session.getTurnOutline', { sessionId: 's-open' }, { deviceId: 'd1', authed: true } as never);
    const forkRes = await handler.handle('session.getTurnOutline', { sessionId: 's-fork' }, { deviceId: 'd1', authed: true } as never);
    const chainedRes = await handler.handle('session.getTurnOutline', { sessionId: 's-chained' }, { deviceId: 'd1', authed: true } as never);
    expect(forkRes).toEqual(openRes);
    expect(chainedRes).toEqual(openRes);
  });

  it('赛马角色会话与未知会话统一按 4004 拒绝（信任边界与 session.getMessages 一致）', async () => {
    const handler = makeHandler({ 's-race': SAMPLE_MSGS });
    await expect(
      handler.handle('session.getTurnOutline', { sessionId: 's-race' }, { deviceId: 'd1', authed: true } as never),
    ).rejects.toMatchObject({ code: 4004 });
    await expect(
      handler.handle('session.getTurnOutline', { sessionId: 's-missing' }, { deviceId: 'd1', authed: true } as never),
    ).rejects.toMatchObject({ code: 4004 });
  });

  it('★ 连续非 degraded 戳漂移时三个消息读取 RPC 必须拒绝返回失配数据，session.digests 必须跳过并禁止签章，getRuntime 遇 degraded 禁止回退同步 getMessages', async () => {
    let stampTick = 0;
    const stampSync = vi.fn();
    const getMessagesSpy = vi.fn(() => SAMPLE_MSGS);
    const usageSnapshotForSpy = vi.fn(() => ({ used: 999, size: 1000 }));
    const deps = {
      sessions: {
        list: () => [
          {
            id: 's-open',
            engine: 'codex',
            modelId: 'gpt-5',
            status: 'idle',
            archived: false,
            updatedAt: 100,
          },
        ],
        getMessages: getMessagesSpy,
        readMessagesStampAsync: async () => `s-${++stampTick}`,
        readMessagesColdAsync: async () => ({
          messages: SAMPLE_MSGS,
          stamp: `c:s-${stampTick}|0`,
          resident: false,
          degraded: false,
        }),
        usageSnapshotFor: usageSnapshotForSpy,
        liveUsageSnapshotFor: () => undefined,
      },
      service: {
        buildRuntimeView: (_meta: unknown, opts?: { preloadedUsageFallback?: { used: number; size: number } | null }) => {
          if (opts?.preloadedUsageFallback === undefined) {
            usageSnapshotForSpy();
          }
          return {
            models: { current: 'gpt-5', available: ['gpt-5'], labels: { 'gpt-5': 'GPT-5' }, multiProvider: false },
            thinking: { current: 'high', available: ['high'] },
            providerScope: { current: 'openai', effectiveMultiProvider: false, choices: [] },
            usage: opts?.preloadedUsageFallback ?? undefined,
          };
        },
        hasCatalogFallback: () => true,
      },
    } as unknown as ConstructorParameters<typeof RpcHandler>[0];
    const handler = new RpcHandler(deps);

    // 三个消息读取 RPC 在 3 次非 degraded 戳漂移后均须抛 5001
    await expect(
      handler.handle('session.getMessages', { sessionId: 's-open' }, { deviceId: 'd1', authed: true } as never),
    ).rejects.toMatchObject({ code: 5001, message: 'session_messages_unstable' });
    await expect(
      handler.handle('session.getMessagesTail', { sessionId: 's-open' }, { deviceId: 'd1', authed: true } as never),
    ).rejects.toMatchObject({ code: 5001, message: 'session_messages_unstable' });
    await expect(
      handler.handle('session.getTurnOutline', { sessionId: 's-open' }, { deviceId: 'd1', authed: true } as never),
    ).rejects.toMatchObject({ code: 5001, message: 'session_messages_unstable' });

    // session.digests 在 3 次戳漂移后须跳过该会话且禁止 stampSync
    const digests = await handler.handle(
      'session.digests',
      {},
      { deviceId: 'd1', authed: true, stampSync } as never,
    );
    expect(digests).toEqual([]);
    expect(stampSync).not.toHaveBeenCalled();

    // session.getRuntime 遇 degraded 冷读须显式省略 usage，绝不触发同步 getMessages / usageSnapshotFor
    (deps.sessions as unknown as { readMessagesColdAsync: () => Promise<unknown> }).readMessagesColdAsync = async () => ({
      messages: [],
      stamp: '0',
      resident: false,
      degraded: true,
    });
    const rt = (await handler.handle(
      'session.getRuntime',
      { sessionId: 's-open' },
      { deviceId: 'd1', authed: true } as never,
    )) as { usage?: unknown };
    expect(rt.usage).toBeUndefined();
    expect(getMessagesSpy).not.toHaveBeenCalled();
    expect(usageSnapshotForSpy).not.toHaveBeenCalled();
  });
});
