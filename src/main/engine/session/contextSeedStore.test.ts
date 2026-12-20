import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsFaults = vi.hoisted(() => ({
  failReaddir: null as Error | null,
  failRm: null as Error | null,
  failWriteFile: null as Error | null,
  onWriteJson: null as (() => void) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readdir: (...args: Parameters<typeof real.readdir>) =>
      fsFaults.failReaddir ? Promise.reject(fsFaults.failReaddir) : real.readdir(...args),
    rm: (...args: Parameters<typeof real.rm>) =>
      fsFaults.failRm ? Promise.reject(fsFaults.failRm) : real.rm(...args),
  };
});

vi.mock('../../util/atomicFile', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../util/atomicFile')>();
  return {
    ...real,
    writeJsonAtomic: async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      fsFaults.onWriteJson?.();
      return real.writeJsonAtomic(...args);
    },
    writeFileAtomic: async (...args: Parameters<typeof real.writeFileAtomic>) => {
      if (fsFaults.failWriteFile) throw fsFaults.failWriteFile;
      return real.writeFileAtomic(...args);
    },
  };
});

import type { SessionMeta } from '@shared/types';

import {
  CONTEXT_SEEDS_DIR_NAME,
  ContextSeedStore,
  contextSeedFilePath,
  contextSeedFileStem,
} from './contextSeedStore';

const dirs: string[] = [];

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'cs-seed-store-'));
  dirs.push(d);
  return d;
}

function makeMeta(id: string, extra?: Partial<SessionMeta>): SessionMeta {
  return {
    id,
    engine: 'pi',
    cwd: '/tmp/work',
    chatMode: 'work',
    modelId: 'wb/g:deepseek-flash',
    permissionMode: 'default',
    planMode: false,
    title: 'test',
    status: 'closed',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...extra,
  };
}

afterEach(() => {
  fsFaults.failReaddir = null;
  fsFaults.failRm = null;
  fsFaults.failWriteFile = null;
  fsFaults.onWriteJson = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('ContextSeedStore：contextSeed 外置落盘与清扫', () => {
  it('将 contextSeed 外置至 context-seeds/<id>.txt，sessions.json 不再包含大种子正文，重启可完整恢复', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const store = new ContextSeedStore(dir);
    const bigSeed = `<history>\n${'A'.repeat(20_000)}\n</history>`;
    const m1 = makeMeta('sess-1', { contextSeed: bigSeed });
    const m2 = makeMeta('sess-2');

    await store.persistSessions(metaFile, [m1, m2]);

    const onDisk = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta[];
    expect(onDisk).toHaveLength(2);
    expect('contextSeed' in onDisk[0]!).toBe(false);
    expect('contextSeed' in onDisk[1]!).toBe(false);

    const seedFile = contextSeedFilePath(dir, 'sess-1')!;
    expect(existsSync(seedFile)).toBe(true);
    expect(readFileSync(seedFile, 'utf8')).toBe(bigSeed);

    // 模拟重启：新实例从 sessions.json + context-seeds 异步恢复
    const store2 = new ContextSeedStore(dir);
    const loaded = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta[];
    const res = await store2.startHydrate(loaded).ready;
    expect(res.migratedInline).toBe(false);
    expect(loaded[0]!.contextSeed).toBe(bigSeed);
    expect(loaded[1]!.contextSeed).toBeUndefined();
  });

  it('旧版 sessions.json 含内联 contextSeed 时透明水合，并在下次 persist 时完成外置迁移', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const legacySeed = '<history>\nlegacy inline seed\n</history>';
    const legacy = [makeMeta('legacy-1', { contextSeed: legacySeed })];
    writeFileSync(metaFile, JSON.stringify(legacy), 'utf8');

    const store = new ContextSeedStore(dir);
    const loaded = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta[];
    const res = await store.startHydrate(loaded).ready;
    expect(res.migratedInline).toBe(true);
    expect(loaded[0]!.contextSeed).toBe(legacySeed);

    await store.persistSessions(metaFile, loaded);
    const migratedOnDisk = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta[];
    expect('contextSeed' in migratedOnDisk[0]!).toBe(false);
    expect(readFileSync(contextSeedFilePath(dir, 'legacy-1')!, 'utf8')).toBe(legacySeed);
  });

  it('消费后清掉 contextSeed 时同步删除外置文件；未变更的种子重复 persist 不重复落盘', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const store = new ContextSeedStore(dir);
    const m1 = makeMeta('sess-1', { contextSeed: 'seed-v1' });

    await store.persistSessions(metaFile, [m1]);
    const seedFile = contextSeedFilePath(dir, 'sess-1')!;
    expect(readFileSync(seedFile, 'utf8')).toBe('seed-v1');

    // 篡改磁盘副本探测是否会无谓重写：内容在内存中未变，应跳过写盘
    writeFileSync(seedFile, 'marker-untouched', 'utf8');
    await store.persistSessions(metaFile, [m1]);
    expect(readFileSync(seedFile, 'utf8')).toBe('marker-untouched');

    // 种子正文更新后应重新原子写入
    m1.contextSeed = 'seed-v2';
    await store.persistSessions(metaFile, [m1]);
    expect(readFileSync(seedFile, 'utf8')).toBe('seed-v2');

    // 消费清空后自动删除外置文件
    m1.contextSeed = undefined;
    await store.persistSessions(metaFile, [m1]);
    expect(existsSync(seedFile)).toBe(false);
  });

  it('冷启自动清理无主孤儿种子文件与历史崩溃残留的 .tmp-* 文件', async () => {
    const dir = makeDir();
    const seedsDir = join(dir, CONTEXT_SEEDS_DIR_NAME);
    mkdirSync(seedsDir, { recursive: true });
    const orphanFile = join(seedsDir, 'ghost-session.txt');
    const tmpFile = join(seedsDir, 'sess-1.txt.tmp-12345-1');
    const liveFile = join(seedsDir, 'sess-1.txt');
    writeFileSync(orphanFile, 'orphan', 'utf8');
    writeFileSync(tmpFile, 'partial', 'utf8');
    writeFileSync(liveFile, 'live-seed', 'utf8');

    const store = new ContextSeedStore(dir);
    const metas = [makeMeta('sess-1')];
    const res = await store.startHydrate(metas).ready;
    expect(res.orphansCleaned).toBe(2);
    expect(metas[0]!.contextSeed).toBe('live-seed');

    expect(existsSync(orphanFile)).toBe(false);
    expect(existsSync(tmpFile)).toBe(false);
    expect(existsSync(liveFile)).toBe(true);
  });

  it('水合进行中触发的 persist 会先等水合结束，不把尚未读回的外置种子当已消费误删', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const seedsDir = join(dir, CONTEXT_SEEDS_DIR_NAME);
    mkdirSync(seedsDir, { recursive: true });
    const seedFile = join(seedsDir, 'sess-1.txt');
    writeFileSync(seedFile, 'pending-seed', 'utf8');

    const store = new ContextSeedStore(dir);
    expect(store.pendingReady()).toBeUndefined();
    const metas = [makeMeta('sess-1')];
    const { ready } = store.startHydrate(metas);
    expect(store.pendingReady()).toBeInstanceOf(Promise);

    // 与水合并发的落盘：此刻 metas[0].contextSeed 仍为 undefined
    await store.persistSessions(metaFile, metas);
    await ready;

    expect(store.pendingReady()).toBeUndefined();
    expect(metas[0]!.contextSeed).toBe('pending-seed');
    expect(readFileSync(seedFile, 'utf8')).toBe('pending-seed');
    const onDisk = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta[];
    expect('contextSeed' in onDisk[0]!).toBe(false);
  });

  it('删除已消费种子先于写 sessions.json：json 写失败时外置文件已删，冷启不会复活已投递种子', async () => {
    const dir = makeDir();
    const store = new ContextSeedStore(dir);
    const m1 = makeMeta('sess-1', { contextSeed: 'delivered-seed' });
    const goodMetaFile = join(dir, 'sessions.json');
    await store.persistSessions(goodMetaFile, [m1]);
    const seedFile = contextSeedFilePath(dir, 'sess-1')!;
    expect(existsSync(seedFile)).toBe(true);

    m1.contextSeed = undefined;
    // 目标路径是目录 → 原子 rename 必然失败，模拟「删种之后、写 json 之前」的崩溃窗口
    const badMetaFile = join(dir, 'as-dir');
    mkdirSync(join(badMetaFile, 'occupied'), { recursive: true });
    await expect(store.persistSessions(badMetaFile, [m1])).rejects.toBeTruthy();
    expect(existsSync(seedFile)).toBe(false);

    // 旧 sessions.json 仍是剥离态，冷启水合不会把种子读回
    const store2 = new ContextSeedStore(dir);
    const loaded = JSON.parse(readFileSync(goodMetaFile, 'utf8')) as SessionMeta[];
    await store2.startHydrate(loaded).ready;
    expect(loaded[0]!.contextSeed).toBeUndefined();
  });

  it('旧内联种子与残留外置文件并存时，若首次落盘前即被消费，仍清理残留外置文件不复活', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const seedsDir = join(dir, CONTEXT_SEEDS_DIR_NAME);
    mkdirSync(seedsDir, { recursive: true });
    const staleFile = join(seedsDir, 'sess-1.txt');
    writeFileSync(staleFile, 'stale-disk-seed', 'utf8');

    const store = new ContextSeedStore(dir);
    const m1 = makeMeta('sess-1', { contextSeed: 'newer-inline-seed' });
    await store.startHydrate([m1]).ready;
    expect(m1.contextSeed).toBe('newer-inline-seed');

    // 在首次 persistSessions 前即消费清空
    m1.contextSeed = undefined;
    await store.persistSessions(metaFile, [m1]);
    expect(existsSync(staleFile)).toBe(false);

    // 再次冷启不会把 stale-disk-seed 水合复活
    const store2 = new ContextSeedStore(dir);
    const reloaded = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta[];
    await store2.startHydrate(reloaded).ready;
    expect(reloaded[0]!.contextSeed).toBeUndefined();
  });

  it('withReady：冷启水合中等待水合结束，水合完成后同步直调不插入额外微任务', async () => {
    const dir = makeDir();
    const seedsDir = join(dir, CONTEXT_SEEDS_DIR_NAME);
    mkdirSync(seedsDir, { recursive: true });
    writeFileSync(join(seedsDir, 'sess-1.txt'), 'hydrated-seed', 'utf8');

    const store = new ContextSeedStore(dir);
    const m1 = makeMeta('sess-1');
    store.startHydrate([m1]);

    // 水合进行中调用 withReady：回调执行时必须已经拿到水合后的种子
    let seenDuringHydrate: string | undefined;
    await store.withReady(async () => {
      seenDuringHydrate = m1.contextSeed;
    });
    expect(seenDuringHydrate).toBe('hydrated-seed');

    // 水合完成后调用 withReady：回调的同步前缀应在同一调用栈内立刻执行
    let syncExecuted = false;
    const p = store.withReady(async () => {
      syncExecuted = true;
    });
    expect(syncExecuted).toBe(true);
    await p;
  });

  it('异步写盘中途若另一会话刚设置新 contextSeed，不得被剥离出 sessions.json（保留内联兜底待下次外置）', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const store = new ContextSeedStore(dir);
    const m1 = makeMeta('sess-1', { contextSeed: 'seed-1' });
    const m2 = makeMeta('sess-2');
    let m2Reads = 0;
    Object.defineProperty(m2, 'contextSeed', {
      enumerable: true,
      configurable: true,
      get() {
        m2Reads++;
        // 第 1 次（收集 toWrite）尚无种子；后续（写盘 await 后检查活跃集与构造 stripped）模拟异步期间新写入的种子
        return m2Reads === 1 ? undefined : 'mid-flight-new-seed';
      },
    });

    await store.persistSessions(metaFile, [m1, m2]);
    const onDisk = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta[];
    expect('contextSeed' in onDisk[0]!).toBe(false);
    expect(onDisk[1]!.contextSeed).toBe('mid-flight-new-seed');
  });

  it('非 UUID 会话 ID 清洗带哈希防碰撞，标准 UUID 保持原样', () => {
    const uuid = '5376874c-c876-4a39-86e3-0b23492da17d';
    expect(contextSeedFileStem(uuid)).toBe(uuid);
    const s1 = contextSeedFileStem('a/b');
    const s2 = contextSeedFileStem('a:b');
    expect(s1).toBeTruthy();
    expect(s2).toBeTruthy();
    expect(s1).not.toBe(s2);
  });

  it('跨重启墓碑：sessions.json 含空串墓碑 contextSeed="" 时冷启禁止复活遗留 .txt 并自动清扫', async () => {
    const dir = makeDir();
    const seedsDir = join(dir, CONTEXT_SEEDS_DIR_NAME);
    mkdirSync(seedsDir, { recursive: true });
    const zombieFile = join(seedsDir, 'sess-tombstone.txt');
    writeFileSync(zombieFile, 'already-consumed-seed', 'utf8');

    const store = new ContextSeedStore(dir);
    const meta = makeMeta('sess-tombstone', { contextSeed: '' });
    const { migratedInline, ready } = store.startHydrate([meta]);
    expect(migratedInline).toBe(true);
    // 同步阶段立即清掉内存中的空串，不让上层看到 ''
    expect(meta.contextSeed).toBeUndefined();
    await ready;
    expect(meta.contextSeed).toBeUndefined();
    expect(existsSync(zombieFile)).toBe(false);
  });

  it('单文件水合读盘失败时记录待重试：strict withReady 重试失败即阻断，恢复可读后自动补水合放行', async () => {
    const dir = makeDir();
    const seedsDir = join(dir, CONTEXT_SEEDS_DIR_NAME);
    mkdirSync(seedsDir, { recursive: true });
    // 用同名目录制造 readFile EISDIR 读盘失败（跨平台稳定、无需改 chmod 避开 root 失效）
    const brokenSeedPath = join(seedsDir, 'sess-unreadable.txt');
    mkdirSync(brokenSeedPath);

    const store = new ContextSeedStore(dir);
    const meta = makeMeta('sess-unreadable');
    await store.startHydrate([meta]).ready;
    expect(meta.contextSeed).toBeUndefined();

    // 仍不可读时，strict 模式必须抛错阻断而非静默无历史发首轮
    await expect(
      store.withReady(async () => 'should-not-run', { sessionId: 'sess-unreadable', strict: true }),
    ).rejects.toThrow(/Failed to load external contextSeed/u);

    // 故障消除、恢复为真实文件后，再次 withReady 自动重试补读并放行
    rmSync(brokenSeedPath, { recursive: true, force: true });
    writeFileSync(brokenSeedPath, 'recovered-seed-after-retry', 'utf8');
    const seen = await store.withReady(async () => meta.contextSeed, {
      sessionId: 'sess-unreadable',
      strict: true,
    });
    expect(seen).toBe('recovered-seed-after-retry');
  });

  it('删除循环期间刚发生的异步消费会在写 sessions.json 前被第二轮补删，且删除失败时写入跨重启墓碑', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const store = new ContextSeedStore(dir);
    const m1 = makeMeta('sess-del-1', { contextSeed: 'seed-a' });
    const m2 = makeMeta('sess-del-2', { contextSeed: 'seed-b' });
    await store.persistSessions(metaFile, [m1, m2]);

    // 消费 m1 并把 m2 设为在 m1 删除等待期间刚被消费
    m1.contextSeed = undefined;
    let m2Reads = 0;
    Object.defineProperty(m2, 'contextSeed', {
      enumerable: true,
      configurable: true,
      get() {
        m2Reads++;
        // 第 1 次（toWrite）和第 2 次（第 1 轮 liveActiveSeedIds）仍为 'seed-b'，第 3 次起（第 2 轮复查与 stripped）已被消费
        return m2Reads <= 2 ? 'seed-b' : undefined;
      },
    });
    await store.persistSessions(metaFile, [m1, m2]);
    expect(existsSync(contextSeedFilePath(dir, 'sess-del-1')!)).toBe(false);
    expect(existsSync(contextSeedFilePath(dir, 'sess-del-2')!)).toBe(false);
  });

  it('三会话并发消费跨越两轮删盘时，必写 contextSeed:"" 墓碑并由写后复查补删遗留文件（模拟崩溃重启仍防复活）', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const store = new ContextSeedStore(dir);
    const m1 = makeMeta('sess-c1', { contextSeed: 'seed-1' });
    const m2 = makeMeta('sess-c2', { contextSeed: 'seed-2' });
    const m3 = makeMeta('sess-c3', { contextSeed: 'seed-3' });
    await store.persistSessions(metaFile, [m1, m2, m3]);

    // m1 先消费；m2 在第 2 轮快照前消费；m3 在第 2 轮快照之后（进入 stripped 前）消费
    m1.contextSeed = undefined;
    let m2Reads = 0;
    Object.defineProperty(m2, 'contextSeed', {
      enumerable: true,
      configurable: true,
      get() {
        m2Reads++;
        return m2Reads <= 2 ? 'seed-2' : undefined;
      },
    });
    let m3Reads = 0;
    Object.defineProperty(m3, 'contextSeed', {
      enumerable: true,
      configurable: true,
      get() {
        m3Reads++;
        return m3Reads <= 3 ? 'seed-3' : undefined;
      },
    });

    await store.persistSessions(metaFile, [m1, m2, m3]);
    expect(existsSync(contextSeedFilePath(dir, 'sess-c1')!)).toBe(false);
    expect(existsSync(contextSeedFilePath(dir, 'sess-c2')!)).toBe(false);
    // writeJsonAtomic 后的同轮补删也会清除 sess-c3.txt
    expect(existsSync(contextSeedFilePath(dir, 'sess-c3')!)).toBe(false);

    const disk = JSON.parse(readFileSync(metaFile, 'utf8')) as Array<Record<string, unknown>>;
    expect(disk.find((r) => r.id === 'sess-c3')?.contextSeed).toBe('');

    // 模拟进程在 writeJsonAtomic 后、写后补删前崩溃（遗留 sess-c3.txt）：重启水合时空串墓碑必须阻止复活并补删文件
    writeFileSync(contextSeedFilePath(dir, 'sess-c3')!, 'seed-3', 'utf8');
    const restarted = new ContextSeedStore(dir);
    const restartedMetas = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta[];
    await restarted.startHydrate(restartedMetas).ready;
    expect(restartedMetas.find((r) => r.id === 'sess-c3')?.contextSeed).toBeUndefined();
    expect(existsSync(contextSeedFilePath(dir, 'sess-c3')!)).toBe(false);
  });

  it('hydrateDirError 延迟重试不误删运行期新建会话种子，也不清扫在途 .tmp-* 文件', async () => {
    const dir = makeDir();
    const seedsDir = join(dir, 'context-seeds');
    const metaFile = join(dir, 'sessions.json');
    // 用同名普通文件占位让首次 readdir 报 ENOTDIR（触发 hydrateDirError）
    writeFileSync(seedsDir, 'not-a-directory', 'utf8');

    const store = new ContextSeedStore(dir);
    const mStartup = makeMeta('sess-startup');
    await store.startHydrate([mStartup]).ready;

    // 恢复目录并放入启动期旧种子、运行期新会话种子与在途 .tmp-* 文件
    rmSync(seedsDir, { force: true });
    mkdirSync(seedsDir, { recursive: true });
    const startupSeedPath = contextSeedFilePath(dir, 'sess-startup')!;
    const tmpPath = join(seedsDir, 'in-flight.txt.tmp-12345');
    writeFileSync(startupSeedPath, 'startup-seed-recovered', 'utf8');
    writeFileSync(tmpPath, 'in-flight', 'utf8');

    const mNew = makeMeta('sess-runtime-new', { contextSeed: 'runtime-new-seed' });
    await store.persistSessions(metaFile, [mStartup, mNew]);

    // 延迟重试补回了启动期种子，同时严禁误删运行期新会话种子或在途 .tmp-*
    expect(mStartup.contextSeed).toBe('startup-seed-recovered');
    expect(readFileSync(contextSeedFilePath(dir, 'sess-runtime-new')!, 'utf8')).toBe('runtime-new-seed');
    expect(existsSync(tmpPath)).toBe(true);
  });

  it('P2-A：hydrateDirError 未入 persisted 且 removeSeedFile 的 rm 失败时，登记墓碑防复活并在恢复后补删', async () => {
    const dir = makeDir();
    const seedsDir = join(dir, 'context-seeds');
    const metaFile = join(dir, 'sessions.json');
    mkdirSync(seedsDir, { recursive: true });
    const seedPath = contextSeedFilePath(dir, 'sess-undo')!;
    writeFileSync(seedPath, 'stale-before-undo', 'utf8');

    const store = new ContextSeedStore(dir);
    const mUndo = makeMeta('sess-undo');
    fsFaults.failReaddir = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    await store.startHydrate([mUndo]).ready;

    // 模拟 undo 截空调用 removeSeedFile，此时目录仍无删权限（rm 抛 EACCES）
    fsFaults.failRm = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    store.removeSeedFile('sess-undo');
    await store.persistSessions(metaFile, [mUndo]);

    // 必须写出 contextSeed:"" 墓碑防重启复活
    const disk = JSON.parse(readFileSync(metaFile, 'utf8')) as Array<Record<string, unknown>>;
    expect(disk.find((r) => r.id === 'sess-undo')?.contextSeed).toBe('');

    // 目录读权限恢复但删盘仍失败：重试不得把旧 .txt 复活进内存
    fsFaults.failReaddir = null;
    await store.withReady(async () => undefined, { sessionId: 'sess-undo' });
    expect(mUndo.contextSeed).toBeUndefined();
    expect(existsSync(seedPath)).toBe(true);

    // 删盘恢复后，下一次 persist 自动补删旧 .txt 并去掉墓碑
    fsFaults.failRm = null;
    await store.persistSessions(metaFile, [mUndo]);
    expect(existsSync(seedPath)).toBe(false);
    const cleanedDisk = JSON.parse(readFileSync(metaFile, 'utf8')) as Array<Record<string, unknown>>;
    expect('contextSeed' in cleanedDisk.find((r) => r.id === 'sess-undo')!).toBe(false);
  });

  it('writeJsonAtomic 异步窗口内发生的消费在同轮锁内补删 .txt（删失败则补写空串墓碑）', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const store = new ContextSeedStore(dir);
    const m1 = makeMeta('sess-post-ok', { contextSeed: 'seed-ok' });
    await store.persistSessions(metaFile, [m1]);

    // 场景 1：writeJsonAtomic 期间消费且 rm 正常 → persistSessions 返回前 .txt 已删
    fsFaults.onWriteJson = () => {
      fsFaults.onWriteJson = null;
      m1.contextSeed = undefined;
    };
    await store.persistSessions(metaFile, [m1]);
    expect(existsSync(contextSeedFilePath(dir, 'sess-post-ok')!)).toBe(false);

    // 场景 2：writeJsonAtomic 期间消费且 rm 失败 → 同轮补写带 contextSeed:"" 墓碑的 sessions.json
    const m2 = makeMeta('sess-post-fail', { contextSeed: 'seed-fail' });
    await store.persistSessions(metaFile, [m2]);
    let writes = 0;
    fsFaults.onWriteJson = () => {
      writes++;
      if (writes === 1) {
        m2.contextSeed = undefined;
        fsFaults.failRm = Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
    };
    await store.persistSessions(metaFile, [m2]);
    expect(writes).toBe(2);
    expect(existsSync(contextSeedFilePath(dir, 'sess-post-fail')!)).toBe(true);
    const disk = JSON.parse(readFileSync(metaFile, 'utf8')) as Array<Record<string, unknown>>;
    expect(disk.find((r) => r.id === 'sess-post-fail')?.contextSeed).toBe('');
  });

  it('restoreSeedFile 原子重写旧种子文件，写入失败时清 persisted 以保留内联兜底', async () => {
    const dir = makeDir();
    const metaFile = join(dir, 'sessions.json');
    const store = new ContextSeedStore(dir);
    const meta = makeMeta('sess-restore', { contextSeed: 'seed-A' });
    await store.persistSessions(metaFile, [meta]);
    const file = contextSeedFilePath(dir, 'sess-restore')!;
    expect(readFileSync(file, 'utf8')).toBe('seed-A');

    // 模拟切换中途已写入新种子 B，随后事务回滚要求恢复旧种子 A
    meta.contextSeed = 'seed-B';
    await store.persistSessions(metaFile, [meta]);
    expect(readFileSync(file, 'utf8')).toBe('seed-B');

    meta.contextSeed = 'seed-A';
    await store.restoreSeedFile('sess-restore', 'seed-A');
    expect(readFileSync(file, 'utf8')).toBe('seed-A');

    // 模拟恢复写盘失败 → persistSessions 也仍写盘失败时必须保留内联旧值（不误剥离）
    fsFaults.failWriteFile = Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    await store.restoreSeedFile('sess-restore', 'seed-A');
    await store.persistSessions(metaFile, [meta]);
    const inlineDisk = JSON.parse(readFileSync(metaFile, 'utf8')) as Array<Record<string, unknown>>;
    expect(inlineDisk.find((r) => r.id === 'sess-restore')?.contextSeed).toBe('seed-A');

    // 写盘恢复后，下一次 persist 自动重新外置
    fsFaults.failWriteFile = null;
    await store.persistSessions(metaFile, [meta]);
    expect(readFileSync(file, 'utf8')).toBe('seed-A');
    const disk = JSON.parse(readFileSync(metaFile, 'utf8')) as Array<Record<string, unknown>>;
    expect('contextSeed' in disk.find((r) => r.id === 'sess-restore')!).toBe(false);
  });
});
