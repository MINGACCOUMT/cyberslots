/**
 * WebPasswordStore 单测（V2 密码管理器主进程半边）：
 * 捕获→确认→落库 / 同凭据静默更新 / 改密覆盖 / 黑名单 / 填充取用序与计数 /
 * safeStorage 不可用整功能禁用 / 防抖落盘与重载 / 挂起超时丢弃。
 * electron（app/safeStorage）与 logger 全部 mock；safeStorage 用可逆假加密
 * （enc: 前缀），落盘文件断言不含明文密码。
 */

import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 每个用例独立 userData 目录（beforeEach 重置）。 */
let dataDir = '';
/** safeStorage 可用开关（用例可临时关掉）。 */
let encAvailable = true;
/** 模拟 encryptString 抛错（P2-8 失败回滚与保留挂起）。 */
let encThrow = false;

vi.mock('electron', () => ({
  app: { getPath: () => dataDir },
  safeStorage: {
    isEncryptionAvailable: () => encAvailable,
    // 假加密：可逆前缀变换（断言落盘不含明文即可，真实加密由 safeStorage 保证）
    encryptString: (s: string) => {
      if (encThrow) throw new Error('encrypt boom');
      return Buffer.from(`enc:${s}`, 'utf8');
    },
    decryptString: (b: Buffer) => {
      const s = b.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('decrypt failed');
      return s.slice(4);
    },
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { IPC } from '@shared/ipc';
import type { WebPasswordSaveAsk } from '@shared/webBrowser';
import { WebPasswordStore } from './passwordStore';

type Send = ReturnType<typeof vi.fn>;

function makeStore(enabled = true): { store: WebPasswordStore; send: Send; flag: { on: boolean } } {
  const send = vi.fn();
  const flag = { on: enabled };
  const store = new WebPasswordStore({ send, enabled: () => flag.on });
  return { store, send, flag };
}

/** 最后一次 saveAsk 推送的负载。 */
function lastAsk(send: Send): WebPasswordSaveAsk | undefined {
  const calls = send.mock.calls.filter((c: unknown[]) => c[0] === IPC.webPasswordSaveAsk);
  const last = calls[calls.length - 1];
  return last ? (last[1] as WebPasswordSaveAsk) : undefined;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cyberslots-pw-test-'));
  encAvailable = true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-15T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('WebPasswordStore', () => {
  it('捕获新凭据 → 推送确认；答复 save 后加密落库（快照不见明文）', () => {
    const { store, send } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'p@ss' });
    const ask = lastAsk(send);
    expect(ask).toBeDefined();
    expect(ask?.origin).toBe('https://a.com');
    expect(ask?.username).toBe('u1');
    store.answer(ask!.requestId, 'save');
    const snap = store.snapshot();
    expect(snap.available).toBe(true);
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0]).toMatchObject({ origin: 'https://a.com', username: 'u1', useCount: 1 });
    // 落盘：防抖 800ms 后写文件；文件内不得出现明文密码
    vi.advanceTimersByTime(900);
    const file = join(dataDir, 'webPasswords.json');
    expect(existsSync(file)).toBe(true);
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('p@ss');
    expect(raw).not.toContain('enc:'); // 假密文也经 base64，文件里只见编码后形态
    expect(raw).toContain(Buffer.from('enc:p@ss', 'utf8').toString('base64'));
  });

  it('同 origin+username 且密码相同 → 静默刷新 lastUsed，不再推送确认', () => {
    const { store, send } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'p@ss' });
    store.answer(lastAsk(send)!.requestId, 'save');
    send.mockClear();
    vi.setSystemTime(new Date('2026-08-15T01:00:00Z'));
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'p@ss' });
    expect(lastAsk(send)).toBeUndefined();
    expect(store.snapshot().entries[0]?.useCount).toBe(2);
  });

  it('同 origin+username 密码不同 → 再次确认，save 覆盖更新（仍只 1 条）', () => {
    const { store, send } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'old' });
    store.answer(lastAsk(send)!.requestId, 'save');
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'new' });
    const ask = lastAsk(send);
    expect(ask).toBeDefined();
    store.answer(ask!.requestId, 'save');
    const snap = store.snapshot();
    expect(snap.entries).toHaveLength(1);
    // 覆盖后 fill 出来的是新密码
    expect(store.fill('https://a.com')).toEqual({ username: 'u1', password: 'new' });
  });

  it('never → origin 进黑名单，后续捕获直接丢弃；移除黑名单后恢复提示', () => {
    const { store, send } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'p@ss' });
    store.answer(lastAsk(send)!.requestId, 'never');
    expect(store.snapshot().blacklist).toContain('https://a.com');
    send.mockClear();
    store.capture({ origin: 'https://a.com', username: 'u2', password: 'x' });
    expect(lastAsk(send)).toBeUndefined();
    store.blacklistRemove('https://a.com');
    store.capture({ origin: 'https://a.com', username: 'u2', password: 'x' });
    expect(lastAsk(send)).toBeDefined();
  });

  it('fill 取 lastUsed 最新者并计使用；功能关闭 / 非 http origin 返回 null', () => {
    const { store, send, flag } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'old-user', password: 'p1' });
    store.answer(lastAsk(send)!.requestId, 'save');
    vi.setSystemTime(new Date('2026-08-15T02:00:00Z'));
    store.capture({ origin: 'https://a.com', username: 'new-user', password: 'p2' });
    store.answer(lastAsk(send)!.requestId, 'save');
    expect(store.fill('https://a.com')).toEqual({ username: 'new-user', password: 'p2' });
    expect(store.fill('https://other.com')).toBeNull();
    flag.on = false;
    expect(store.fill('https://a.com')).toBeNull();
    flag.on = true;
    // 开关关闭期间捕获也应被丢弃
    flag.on = false;
    send.mockClear();
    store.capture({ origin: 'https://b.com', username: 'u', password: 'p' });
    expect(lastAsk(send)).toBeUndefined();
  });

  it('safeStorage 不可用：捕获/填充全短路，快照 available=false', () => {
    encAvailable = false;
    const { store, send } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'p@ss' });
    expect(lastAsk(send)).toBeUndefined();
    expect(store.fill('https://a.com')).toBeNull();
    expect(store.snapshot().available).toBe(false);
  });

  it('确认挂起超时（5 分钟）后答复无效，不落库', () => {
    const { store, send } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'p@ss' });
    const ask = lastAsk(send)!;
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    store.answer(ask.requestId, 'save');
    expect(store.snapshot().entries).toHaveLength(0);
  });

  it('新捕获顶替旧挂起（旧 requestId 答复无效）', () => {
    const { store, send } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'p1' });
    const first = lastAsk(send)!;
    store.capture({ origin: 'https://b.com', username: 'u2', password: 'p2' });
    const second = lastAsk(send)!;
    store.answer(first.requestId, 'save');
    expect(store.snapshot().entries).toHaveLength(0);
    store.answer(second.requestId, 'save');
    expect(store.snapshot().entries).toHaveLength(1);
  });

  it('remove / clearAll / 落盘重载', () => {
    const { store, send } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'p1' });
    store.answer(lastAsk(send)!.requestId, 'save');
    store.capture({ origin: 'https://b.com', username: 'u2', password: 'p2' });
    store.answer(lastAsk(send)!.requestId, 'save');
    vi.advanceTimersByTime(900);
    // 重载：新实例从磁盘读到 2 条
    const reload = new WebPasswordStore({ send: vi.fn(), enabled: () => true });
    expect(reload.snapshot().entries).toHaveLength(2);
    const victim = reload.snapshot().entries.find((e) => e.origin === 'https://a.com');
    expect(reload.remove(victim!.id).entries).toHaveLength(1);
    expect(reload.clearAll().entries).toHaveLength(0);
  });

  it('落盘文件损坏 → 空库起步不抛错', () => {
    const { store, send } = makeStore();
    store.capture({ origin: 'https://a.com', username: 'u1', password: 'p1' });
    store.answer(lastAsk(send)!.requestId, 'save');
    vi.advanceTimersByTime(900);
    // 写坏文件后新实例读取
    const file = join(dataDir, 'webPasswords.json');
    writeFileSync(file, readFileSync(file, 'utf8').slice(0, 10), 'utf8');
    const reload = new WebPasswordStore({ send: vi.fn(), enabled: () => true });
    expect(reload.snapshot().entries).toHaveLength(0);
  });
});

describe('WebPasswordStore S4 会话身份路由与回嵌迁移', () => {
  it('携带 sessionId 路由并能在 migrateSession 复用同一 requestId，在 answer/TTL/cancelForSession 双端清屏', () => {
    const sendAsk = vi.fn();
    const store = new WebPasswordStore({
      send: vi.fn(),
      sendAsk,
      enabled: () => true,
    });

    store.capture({ origin: 'https://login.example', username: 'alice', password: 'secret' }, 's1');
    expect(sendAsk).toHaveBeenCalledTimes(1);
    const firstAsk = sendAsk.mock.calls[0]![0] as WebPasswordSaveAsk;
    expect(firstAsk.sessionId).toBe('s1');
    expect(store.pendingSessionId(firstAsk.requestId)).toBe('s1');
    expect(store.pendingSessionId('wrong-id')).toBeUndefined();

    // 弹出/回嵌迁移沿用同一 requestId 且只迁匹配会话
    store.migrateSession('other-session');
    expect(sendAsk).toHaveBeenCalledTimes(1);
    store.migrateSession('s1');
    expect(sendAsk).toHaveBeenCalledTimes(2);
    expect((sendAsk.mock.calls[1]![0] as WebPasswordSaveAsk).requestId).toBe(firstAsk.requestId);

    // 组销毁清理明文并向新宿主发送 null 清屏，迟到 answer 不落库
    store.cancelForSession('s1');
    expect(sendAsk).toHaveBeenLastCalledWith(null, 's1');
    store.answer(firstAsk.requestId, 'save');
    expect(store.snapshot().entries).toHaveLength(0);

    // 新捕获再超时同样推送 null 清屏
    store.capture({ origin: 'https://login.example', username: 'bob', password: 'pw2' }, 's2');
    sendAsk.mockClear();
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    expect(sendAsk).toHaveBeenCalledWith(null, 's2');
  });

  it('dispose flushes debounced persistence synchronously, answer respects enabled(), and falsy requestId fails closed', () => {
    let isEnabled = true;
    const send = vi.fn();
    const store = new WebPasswordStore({ send, enabled: () => isEnabled });

    store.capture({ origin: 'https://flush.example', username: 'u1', password: 'pw1' }, 's1');
    const req1 = lastAsk(send)!.requestId;
    expect(store.pendingSessionId('')).toBeUndefined();
    expect(store.pendingSessionId(req1)).toBe('s1');

    // Save within debounce window (< 800ms), then dispose immediately
    store.answer(req1, 'save');
    store.dispose();
    const reloaded = new WebPasswordStore({ send: vi.fn(), enabled: () => true });
    expect(reloaded.snapshot().entries.some((e) => e.origin === 'https://flush.example')).toBe(true);

    // Turning password manager off before answering refuses persisting/blacklisting
    const store2 = new WebPasswordStore({ send, enabled: () => isEnabled });
    store2.capture({ origin: 'https://disabled.example', username: 'u2', password: 'pw2' }, 's1');
    const req2 = lastAsk(send)!.requestId;
    isEnabled = false;
    expect(store2.answer(req2, 'save')).toEqual({ ok: false, error: 'disabled' });
    expect(store2.snapshot().entries.some((e) => e.origin === 'https://disabled.example')).toBe(false);
  });

  it('encryptString 抛错或磁盘 writeNow 失败时拒绝确认并保留 pending 与回滚内存变更', () => {
    const { store, send } = makeStore();
    store.capture({ origin: 'https://fail-enc.example', username: 'u1', password: 'pw1' }, 's1');
    const reqEnc = lastAsk(send)!.requestId;

    // 1) encryptString 抛错 → 返回 encrypt-failed，保留 pending 以便重答，条目不入库
    encThrow = true;
    try {
      expect(store.answer(reqEnc, 'save')).toEqual({ ok: false, error: 'encrypt-failed' });
    } finally {
      encThrow = false;
    }
    expect(store.pendingSessionId(reqEnc)).toBe('s1');
    expect(store.snapshot().entries.some((e) => e.origin === 'https://fail-enc.example')).toBe(false);

    // 2) synchronous writeNow() 失败 → save 与 never 均回滚并保留 pending，返回 persist-failed
    mkdirSync(join(dataDir, 'webPasswords.json'));
    expect(store.answer(reqEnc, 'save')).toEqual({ ok: false, error: 'persist-failed' });
    expect(store.pendingSessionId(reqEnc)).toBe('s1');
    expect(store.snapshot().entries.some((e) => e.origin === 'https://fail-enc.example')).toBe(false);

    expect(store.answer(reqEnc, 'never')).toEqual({ ok: false, error: 'persist-failed' });
    expect(store.pendingSessionId(reqEnc)).toBe('s1');
    expect(store.snapshot().blacklist).not.toContain('https://fail-enc.example');

    // 非法 decision 不得穿透降级为 save
    const { store: storeClean, send: sendClean } = makeStore();
    storeClean.capture({ origin: 'https://invalid-dec.com', username: 'u', password: 'p' });
    const reqInvalid = lastAsk(sendClean)!.requestId;
    expect(storeClean.answer(reqInvalid, 'bogus' as never)).toEqual({ ok: false, error: 'missing' });
    expect(storeClean.snapshot().entries.some((e) => e.origin === 'https://invalid-dec.com')).toBe(false);
  });
});
