/**
 * contextSeedStore — 将会话大体积一次性 `contextSeed` 从 `sessions.json` 外置至
 * `<userDataDir>/context-seeds/<sessionId>.txt`。
 *
 * 背景：
 *   1. `sessions.json` 承载高频状态写盘（200ms 防抖全量原子覆写），实测 59 条未消费种子
 *      曾占 4.38MB（整份文件 6.1MB 的 72%），每次心跳/状态更新都在重复序列化并重写数 MB 种子；
 *   2. 外置后 `sessions.json` 仅保留轻量元数据，未变更的种子文件零磁盘 I/O；
 *   3. 写序保证崩溃安全：先原子落盘变更种子 → 再删除已消费/已删会话的种子文件 → 最后原子写剥离后的
 *      `sessions.json`；任一种子文件写失败时回退保留在 `sessions.json` 内联，绝不静默丢失上下文。
 *      删除必须先于 `sessions.json`：外置文件本身就是「仍待投递」的唯一凭据，若先写 json 再删文件，
 *      两步之间崩溃或删除失败都会让已投递过的种子在下次冷启被水合「复活」，向引擎重复回放整段历史；
 *      删除失败的条目留在 `persisted` 中，下次落盘重试；
 *   4. 全链路纯异步 `fs/promises`（零同步 I/O 阻塞主线程）：冷启并发水合外置种子并清理无主孤儿，
 *      兼容旧版内联 `sessions.json` 并在首次落盘时自动迁移外置。
 */

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { SessionMeta } from '@shared/types';

import { log } from '../../log/logger';
import { writeFileAtomic, writeJsonAtomic } from '../../util/atomicFile';

export const CONTEXT_SEEDS_DIR_NAME = 'context-seeds';

const SAFE_STEM_RE = /^[A-Za-z0-9_-]+$/;

/**
 * 将 sessionId 映射为安全无碰撞文件名干：
 *  - 标准 UUID / 纯 `[A-Za-z0-9_-]` ID 原样保留（零变更兼容存量文件）；
 *  - 含其它字符的历史/导入 ID 追加 8 位 SHA-256 摘要，杜绝 `a/b` 与 `a:b` 映射到同一文件串用种子。
 */
export function contextSeedFileStem(sessionId: string): string | undefined {
  if (!sessionId) return undefined;
  if (SAFE_STEM_RE.test(sessionId)) return sessionId;
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'id';
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 8);
  return `${safe}__${digest}`;
}

/** 会话外置种子文件路径（`<userDataDir>/context-seeds/<stem>.txt`）。 */
export function contextSeedFilePath(userDataDir: string, sessionId: string): string | undefined {
  const stem = contextSeedFileStem(sessionId);
  return stem ? join(userDataDir, CONTEXT_SEEDS_DIR_NAME, `${stem}.txt`) : undefined;
}

export interface HydrateContextSeedsResult {
  /** 是否存在旧版内联 `contextSeed` 需要落盘外置迁移。 */
  migratedInline: boolean;
  /** 发现并清理的孤儿/临时文件数。 */
  orphansCleaned: number;
}

export interface WithReadyOptions {
  /** 关联会话 ID：若该会话外置种子首次水合读盘失败，会在执行前自动重试读盘一次。 */
  sessionId?: string;
  /** 为 true 且重试读盘仍失败时抛错阻断，防止在未知种子状态下静默无历史发首轮又在下次重启错序重播。 */
  strict?: boolean;
}

export class ContextSeedStore {
  private readonly seedsDir: string;
  /** sessionId → 已落盘的种子正文（仅在正文变更时才写盘，避免高频 persistMetas 重复写种）。 */
  private readonly persisted = new Map<string, string>();
  /** 首次水合读盘失败的单会话外置文件，供后续访问/落盘前重试。 */
  private readonly failedHydrates = new Map<string, { meta: SessionMeta; file: string }>();
  private hydrateDirError: Error | undefined;
  private hydrateSnapshot:
    | { byStem: Map<string, SessionMeta>; consumedTombstones: Set<string> }
    | undefined;
  /** 串行化全部外置种子写/删 I/O，防止 removeSeedFile 与 persistSessions 并发竞态。 */
  private ioChain: Promise<void> = Promise.resolve();
  private dirEnsured = false;
  private readyPromise: Promise<void> = Promise.resolve();
  /** 冷启水合是否已结束；已结束时调用方走同步快路径，不额外让出事件循环。 */
  private ready = true;

  constructor(private readonly userDataDir: string) {
    this.seedsDir = join(userDataDir, CONTEXT_SEEDS_DIR_NAME);
  }

  private serializeIo<T>(op: () => Promise<T>): Promise<T> {
    const next = this.ioChain.then(op, op);
    this.ioChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** 等待启动期外置种子水合完成（完成后零开销）。 */
  whenReady(): Promise<void> {
    return this.readyPromise;
  }

  /**
   * 水合未结束时返回等待句柄，已结束返回 `undefined`。
   * 供 `persistSessions` 与测试使用：常态下不插入额外 await。
   */
  pendingReady(): Promise<void> | undefined {
    return this.ready ? undefined : this.readyPromise;
  }

  /**
   * 仅当冷启水合尚未完成（或存在失败待重试记录）时异步等待/重试再执行 `fn`；
   * 常态水合已完成且无读盘错误时同步直调 `fn()`，不插入多余 microtask `await`。
   */
  withReady<T>(fn: () => Promise<T>, opts?: WithReadyOptions): Promise<T> {
    const hasPendingError =
      this.hydrateDirError !== undefined ||
      (opts?.sessionId !== undefined && this.failedHydrates.has(opts.sessionId));
    if (this.ready && !hasPendingError) return fn();
    return this.readyPromise
      .then(() => this.retryFailedHydration(opts))
      .then(fn);
  }

  private retryFailedHydration(opts?: WithReadyOptions): Promise<void> {
    return this.serializeIo(async () => {
      if (this.hydrateDirError && this.hydrateSnapshot) {
        await this.hydrateDirAsync(
          this.hydrateSnapshot.byStem,
          false,
          this.hydrateSnapshot.consumedTombstones,
          true,
        );
        if (this.hydrateDirError && opts?.strict) {
          throw new Error(
            `Failed to load external context-seeds directory: ${this.hydrateDirError.message}`,
          );
        }
      }
      const sid = opts?.sessionId;
      if (sid) {
        const entry = this.failedHydrates.get(sid);
        if (entry) {
          await this.readSingleSeed(entry.meta, entry.file);
          if (this.failedHydrates.has(sid) && opts.strict) {
            throw new Error(`Failed to load external contextSeed for session ${sid}`);
          }
        }
      }
    });
  }

  private async readSingleSeed(meta: SessionMeta, fullPath: string): Promise<void> {
    try {
      const text = await readFile(fullPath, 'utf8');
      this.failedHydrates.delete(meta.id);
      if (!text) {
        await rm(fullPath, { force: true }).catch(() => {});
        return;
      }
      if (meta.contextSeed === undefined) {
        meta.contextSeed = text;
      }
      this.persisted.set(meta.id, text);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.failedHydrates.delete(meta.id);
        return;
      }
      this.failedHydrates.set(meta.id, { meta, file: fullPath });
      log.warn(
        'session',
        'load external contextSeed failed',
        { sessionId: meta.id },
        err instanceof Error ? err : undefined,
      );
    }
  }

  /**
   * 异步将外置种子水合回 `SessionMeta.contextSeed`：
   *  - 同步阶段立刻归一化空串墓碑（`contextSeed: ''` = 上次删除外置文件失败的跨重启已消费标记）
   *    并判定是否存在旧版内联 `contextSeed`；
   *  - 异步阶段并行读回 `<stem>.txt`（仅填充仍为 `undefined` 且未标墓碑的条目），并清扫孤儿与 `.tmp-*`。
   */
  startHydrate(metas: SessionMeta[]): { migratedInline: boolean; ready: Promise<HydrateContextSeedsResult> } {
    let migratedInline = false;
    const byStem = new Map<string, SessionMeta>();
    const consumedTombstones = new Set<string>();
    this.failedHydrates.clear();
    this.hydrateDirError = undefined;

    for (const meta of metas) {
      if (meta.contextSeed === '') {
        // 空串墓碑：上个进程消费了种子但删外置文件失败；立即从内存清除并登记墓碑阻止冷启复活。
        consumedTombstones.add(meta.id);
        delete meta.contextSeed;
        this.persisted.set(meta.id, '');
        migratedInline = true;
      } else if (typeof meta.contextSeed === 'string') {
        migratedInline = true;
      }
      const stem = contextSeedFileStem(meta.id);
      if (stem) byStem.set(stem, meta);
    }

    this.hydrateSnapshot = { byStem, consumedTombstones };
    this.ready = false;
    const task = this.hydrateDirAsync(byStem, migratedInline, consumedTombstones);
    this.readyPromise = task.then(
      () => {
        this.ready = true;
      },
      () => {
        this.ready = true;
      },
    );
    return { migratedInline, ready: task };
  }

  private async hydrateDirAsync(
    byStem: Map<string, SessionMeta>,
    migratedInline: boolean,
    consumedTombstones: Set<string>,
    isRetry = false,
  ): Promise<HydrateContextSeedsResult> {
    let entries: string[];
    try {
      entries = await readdir(this.seedsDir);
      this.hydrateDirError = undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this.hydrateDirError = err instanceof Error ? err : new Error(String(err));
        log.warn(
          'session',
          'scan context-seeds dir failed',
          { dir: this.seedsDir },
          err instanceof Error ? err : undefined,
        );
      } else {
        this.hydrateDirError = undefined;
      }
      return { migratedInline, orphansCleaned: 0 };
    }

    let orphansCleaned = 0;
    const ops: Array<Promise<void>> = [];

    for (const name of entries) {
      const fullPath = join(this.seedsDir, name);
      if (name.includes('.tmp-')) {
        // 延迟重试期间严禁删 .tmp-*（避开并发写盘临时文件）；仅首次冷启扫盘清理上次崩溃遗留。
        if (!isRetry) {
          orphansCleaned++;
          ops.push(rm(fullPath, { force: true }).catch(() => {}));
        }
        continue;
      }
      if (!name.endsWith('.txt')) continue;
      const stem = name.slice(0, -4);
      const meta = byStem.get(stem);
      if (!meta) {
        // 延迟重试期间启动期 byStem 快照不含运行期新建会话，严禁按过时快照当孤儿误删！
        if (!isRetry) {
          orphansCleaned++;
          ops.push(rm(fullPath, { force: true }).catch(() => {}));
        }
        continue;
      }
      // 若内存里已有活跃新种子（旧版内联或故障期间运行期新写入），优先保留并清除可能过时的墓碑。
      if (typeof meta.contextSeed === 'string') {
        consumedTombstones.delete(meta.id);
        if (!this.persisted.has(meta.id)) {
          // 旧版内联种子优先；先把磁盘上可能残留的旧外置文件记为空串哨兵（永不等于任意非空种子），
          // 既确保首次落盘用内联新值覆写，也确保若内联种子在首次落盘前即被消费，旧文件仍会被删而不会冷启复活。
          this.persisted.set(meta.id, '');
        }
        continue;
      }
      if (consumedTombstones.has(meta.id)) {
        // 已消费墓碑：禁止复活读入内存，立即补删遗留文件；删除失败留在 persisted 供下次 persist 重试。
        ops.push(
          rm(fullPath, { force: true })
            .then(() => {
              this.persisted.delete(meta.id);
              consumedTombstones.delete(meta.id);
            })
            .catch((err) => {
              log.warn(
                'session',
                'cleanup tombstoned contextSeed failed; will retry',
                { sessionId: meta.id },
                err instanceof Error ? err : undefined,
              );
            }),
        );
        continue;
      }
      // 延迟重试时跳过已由本进程持久化过（或刚被消费/删除处理过）的会话，防止把运行期新文件覆盖回旧态。
      if (isRetry && this.persisted.has(meta.id)) continue;
      ops.push(this.readSingleSeed(meta, fullPath));
    }

    await Promise.all(ops);
    if (orphansCleaned > 0) {
      log.info('session', 'stale external contextSeed files cleaned', { count: orphansCleaned });
    }
    return { migratedInline, orphansCleaned };
  }

  /**
   * 原子写 `sessions.json` 并同步外置种子目录：
   *  0. 串行入队并等待冷启水合结束（若曾发生目录扫描失败则先重试），绝不抢在水合前误删未读回种子；
   *  1. 仅写入新增或发生变化的种子文件；
   *  2. 删除已被消费或所属会话已删除的旧种子文件（含删除异步等待期间新发生的消费复查；先于 json）；
   *     若删文件失败，不仅留在 `persisted` 下次重试，还在本次 `sessions.json` 写空串墓碑 `contextSeed: ''`
   *     防跨重启复活；
   *  3. 将剥离 `contextSeed` 后的轻量元数据原子写入 `sessions.json`（写种失败或中途新写入的条目保留内联兜底）。
   */
  persistSessions(metaFile: string, metas: readonly SessionMeta[]): Promise<void> {
    return this.serializeIo(() => this.persistSessionsLocked(metaFile, metas));
  }

  private async persistSessionsLocked(metaFile: string, metas: readonly SessionMeta[]): Promise<void> {
    const pending = this.pendingReady();
    if (pending) await pending;
    if (this.hydrateDirError && this.hydrateSnapshot) {
      await this.hydrateDirAsync(
        this.hydrateSnapshot.byStem,
        false,
        this.hydrateSnapshot.consumedTombstones,
        true,
      );
    }

    const failedInlineFallback = new Set<string>();

    const toWrite: Array<{ id: string; file: string; seed: string }> = [];
    for (const meta of metas) {
      const seed = meta.contextSeed;
      if (!seed) continue;
      if (this.persisted.get(meta.id) === seed) continue;
      const file = contextSeedFilePath(this.userDataDir, meta.id);
      if (!file) {
        failedInlineFallback.add(meta.id);
        continue;
      }
      toWrite.push({ id: meta.id, file, seed });
    }

    if (toWrite.length > 0) {
      try {
        if (!this.dirEnsured) {
          await mkdir(this.seedsDir, { recursive: true });
          this.dirEnsured = true;
        }
      } catch (err) {
        log.error('session', 'create context-seeds dir failed; keeping seeds inline', { count: toWrite.length }, err);
        for (const item of toWrite) failedInlineFallback.add(item.id);
        toWrite.length = 0;
      }
    }

    for (const item of toWrite) {
      try {
        await writeFileAtomic(item.file, item.seed);
        this.persisted.set(item.id, item.seed);
        this.failedHydrates.delete(item.id);
        this.hydrateSnapshot?.consumedTombstones.delete(item.id);
      } catch (err) {
        failedInlineFallback.add(item.id);
        log.error(
          'session',
          'persist external contextSeed failed; keeping inline fallback',
          { sessionId: item.id, chars: item.seed.length },
          err,
        );
      }
    }

    const failedRemoveIds = new Set<string>();
    // 最多两轮删种复查：写完新增种子后按此刻最新内存删除已消费种子；若等待删除期间又有其它会话消费了种子，
    // 第二轮会在写 sessions.json 之前补删，彻底收窄异步消费复活窗口。
    await this.removeInactiveSeeds(metas, failedRemoveIds, 2);
    await writeJsonAtomic(metaFile, this.stripMetas(metas, failedInlineFallback));

    // 最终写 sessions.json 的异步等待期间若仍有种子被消费，在本轮锁内补删遗留 .txt；
    // 仅当出现新的删盘失败（即刚才写出的 JSON 尚无该条空串墓碑）时才补写一次 JSON。
    const postWriteNewFailures = await this.removeInactiveSeeds(metas, failedRemoveIds, 1);
    if (postWriteNewFailures) {
      await writeJsonAtomic(metaFile, this.stripMetas(metas, failedInlineFallback));
    }
  }

  private async removeInactiveSeeds(
    metas: readonly SessionMeta[],
    failedRemoveIds: Set<string>,
    maxPasses: number,
  ): Promise<boolean> {
    let addedFailure = false;
    for (let pass = 0; pass < maxPasses; pass++) {
      const liveActiveSeedIds = new Set<string>();
      for (const meta of metas) {
        if (meta.contextSeed) liveActiveSeedIds.add(meta.id);
      }
      const candidates = [...this.persisted.keys()].filter(
        (id) => !liveActiveSeedIds.has(id) && !failedRemoveIds.has(id),
      );
      if (candidates.length === 0) break;
      for (const persistedId of candidates) {
        const file = contextSeedFilePath(this.userDataDir, persistedId);
        if (!file) {
          this.persisted.delete(persistedId);
          continue;
        }
        try {
          await rm(file, { force: true });
          this.persisted.delete(persistedId);
          this.failedHydrates.delete(persistedId);
          this.hydrateSnapshot?.consumedTombstones.delete(persistedId);
        } catch (err) {
          failedRemoveIds.add(persistedId);
          addedFailure = true;
          log.warn(
            'session',
            'remove consumed contextSeed failed; writing tombstone and will retry',
            { sessionId: persistedId },
            err instanceof Error ? err : undefined,
          );
        }
      }
    }
    return addedFailure;
  }

  private stripMetas(
    metas: readonly SessionMeta[],
    failedInlineFallback: ReadonlySet<string>,
  ): SessionMeta[] {
    return metas.map((meta) => {
      const liveSeed = meta.contextSeed;
      // 仅当该种子已安全落盘到外置文件且与当前内存正文一致时才从 sessions.json 剥离；
      // 写盘失败、或异步写盘期间刚刚新写入内存的种子一律保留内联兜底，绝不在崩溃窗口静默丢种。
      if (liveSeed && (failedInlineFallback.has(meta.id) || this.persisted.get(meta.id) !== liveSeed)) {
        return meta;
      }
      // 消费删盘失败、或删盘等待期间刚被消费而 .txt 仍在磁盘的条目一律写空串墓碑（contextSeed: ''），
      // 即使进程在下次 persist 前崩溃重启也不会把遗留 .txt 复活。
      if (!liveSeed && this.persisted.has(meta.id)) {
        return { ...meta, contextSeed: '' };
      }
      if (!('contextSeed' in meta)) return meta;
      const { contextSeed: _externalized, ...rest } = meta;
      return rest as SessionMeta;
    });
  }

  /** 清理单会话水合失败记录（如 undo 重建新 contextSeed 后旧文件故障已过时）。 */
  clearFailedHydrate(sessionId: string): void {
    this.failedHydrates.delete(sessionId);
  }

  /** 会话删除或 undo 截空时串行异步清理对应的外置种子文件（仅在删除成功后才移出 persisted/墓碑；失败时保底登记空串哨兵与墓碑防复活并留待下次 persist 重试）。 */
  removeSeedFile(sessionId: string): void {
    const file = contextSeedFilePath(this.userDataDir, sessionId);
    if (!file) {
      this.failedHydrates.delete(sessionId);
      this.hydrateSnapshot?.consumedTombstones.delete(sessionId);
      this.persisted.delete(sessionId);
      return;
    }
    void this.serializeIo(async () => {
      const pending = this.pendingReady();
      if (pending) await pending;
      try {
        await rm(file, { force: true });
        this.failedHydrates.delete(sessionId);
        this.hydrateSnapshot?.consumedTombstones.delete(sessionId);
        this.persisted.delete(sessionId);
      } catch (err) {
        // 已主动删除/截空：清理 failedHydrates 阻止 withReady 重读旧文件；
        // 同时登记 consumedTombstones 与 persisted 空串哨兵，保证目录恢复重试不复活旧 .txt 且下次 persist 重试删盘并落墓碑。
        this.failedHydrates.delete(sessionId);
        this.hydrateSnapshot?.consumedTombstones.add(sessionId);
        if (!this.persisted.has(sessionId)) {
          this.persisted.set(sessionId, '');
        }
        log.warn(
          'session',
          'remove external contextSeed failed; tombstoned and will retry',
          { sessionId },
          err instanceof Error ? err : undefined,
        );
      }
    });
  }

  /** 事务回滚时原子恢复已存在的外置种子文件（失败仅记日志并清 persisted 缓存，确保下次 persist 保留内存旧值内联兜底）。 */
  async restoreSeedFile(sessionId: string, seed: string): Promise<void> {
    if (!seed) {
      this.removeSeedFile(sessionId);
      return;
    }
    const file = contextSeedFilePath(this.userDataDir, sessionId);
    if (!file) return;
    await this.serializeIo(async () => {
      const pending = this.pendingReady();
      if (pending) await pending;
      try {
        if (!this.dirEnsured) {
          await mkdir(this.seedsDir, { recursive: true });
          this.dirEnsured = true;
        }
        await writeFileAtomic(file, seed);
        this.persisted.set(sessionId, seed);
        this.failedHydrates.delete(sessionId);
        this.hydrateSnapshot?.consumedTombstones.delete(sessionId);
      } catch (err) {
        this.persisted.delete(sessionId);
        log.warn(
          'session',
          'restore external contextSeed failed; keeping inline fallback in memory',
          { sessionId },
          err instanceof Error ? err : undefined,
        );
      }
    });
  }

  /**
   * 仅供测试复位。**不要**挂进 App Quit 清理：退出期 `markInterruptedOnQuit` 的 persistMetasNow 与
   * disposeAll 并行，若先清空 `persisted`，那次落盘既会重写全部种子，又会漏删已消费种子文件，
   * 让它们在下次冷启被水合复活。
   */
  clearCache(): void {
    this.persisted.clear();
    this.failedHydrates.clear();
    this.hydrateDirError = undefined;
    this.hydrateSnapshot = undefined;
    this.ioChain = Promise.resolve();
    this.dirEnsured = false;
    this.readyPromise = Promise.resolve();
    this.ready = true;
  }
}
