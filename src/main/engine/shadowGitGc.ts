/**
 * shadowGitGc — 影子 git 纯 `--git-dir` 安全 GC 流水线与删检出后死 worktree 影子库清理。
 *
 * 从 `shadowGit.ts` / `sessionLifecycleOpsCoordinator.ts` 拆分，保持单文件分支预算健康：
 * - `runShadowGc`：纯 `--git-dir` 批投影（`cat-file --batch-check` + `update-ref --stdin`）+ 磁盘预检 +
 *   `kept===0` 清僵尸索引 + 启动无变更短路 + 失败即时清理本轮新产 `tmp_pack_*` + 压回阈值后自动解除 `repo-too-large`。
 * - `destroyCleanedWorktreeShadowRoots`：删除 worktree 宿主并物理清理检出后，忽略已终态无 `meta.worktree` 的
 *   `familyLinked` 派生会话，销毁其影子仓库（根治 `cs-1118-*` 泄漏）。
 */

import { access, lstat, mkdir, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { cutText } from '@shared/text';
import { isSessionArchiveBlocked } from '@shared/sessionActivity';
import type { SessionPolicy } from '@shared/sessionPolicy';
import type { SessionMeta, SessionWorktree } from '@shared/types';
import { dirSize } from '../fs/dirSize';
import { log } from '../log/logger';
import { isPathWithin, pathKeyOf } from '../util/pathFlavor';
import { prepareShadowIndexLock, recoverFailedShadowIndexLock } from './shadowGitLock';
import { shadowEventBus, withTracing } from './shadowGitObserver';
import { shadowRepoNameFor, type ShadowStageGitResult } from './shadowGitStaging';

/** `kept === 0`（清索引后只删旧包不写新包）时的低磁盘放行地板。 */
export const GC_EMPTY_MIN_FREE_BYTES = 64 * 1024 * 1024;
/** `kept > 0` repack 额外安全余量（避免 pack 临时文件写爆磁盘）。 */
export const GC_REPACK_HEADROOM_BYTES = 256 * 1024 * 1024;

const VALID_TREE_HASH_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export interface ShadowGcHost {
  gitdirFor(root: string): string;
  minFreeBytes(): number;
  maxRepoBytes(): number;
  gcTimeoutMs(): number;
  freeDiskBytes(fresh: boolean): number;
  git(
    gitdir: string,
    root: string,
    args: string[],
    opts?: { timeoutMs?: number; workTree?: boolean },
  ): Promise<ShadowStageGitResult>;
  gitWithInput(
    gitdir: string,
    root: string,
    args: string[],
    input: string,
    opts?: { timeoutMs?: number; workTree?: boolean },
  ): Promise<ShadowStageGitResult>;
  clearSkippedPaths(gitdir: string): Promise<void>;
  recoverRepoTooLargeIfBelow(root: string, beforeBytes: number, afterBytes: number): void;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export interface ShadowGcRunOptions {
  sessionId?: string;
  caller?: string;
  canClearEmptyIndex?: () => boolean;
  skipIfUnchanged?: boolean;
}

async function listTmpPackNames(gitdir: string): Promise<Set<string>> {
  try {
    const entries = await readdir(join(gitdir, 'objects', 'pack'));
    return new Set(entries.filter((f) => f.startsWith('tmp_pack_')));
  } catch {
    return new Set();
  }
}

async function isAlreadyCompact(host: ShadowGcHost, gitdir: string, root: string): Promise<boolean> {
  const r = await host.git(gitdir, root, ['count-objects', '-v'], { workTree: false });
  if (r.code !== 0) return false;
  let loose = -1;
  let packs = -1;
  let prunePackable = -1;
  let garbage = -1;
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /^([a-z-]+):\s*(\d+)/.exec(line.trim());
    if (!m) continue;
    const n = Number(m[2]);
    if (m[1] === 'count') loose = n;
    else if (m[1] === 'packs') packs = n;
    else if (m[1] === 'prune-packable') prunePackable = n;
    else if (m[1] === 'garbage') garbage = n;
  }
  return loose === 0 && packs >= 0 && packs <= 1 && prunePackable === 0 && garbage === 0;
}

export async function runShadowGc(
  host: ShadowGcHost,
  root: string,
  keepHashes: Iterable<string> | (() => Iterable<string>),
  ctx?: ShadowGcRunOptions,
): Promise<{ beforeBytes: number; afterBytes: number; skippedLowDisk?: boolean; skippedUnchanged?: boolean } | null> {
  return withTracing(
    root,
    'gc',
    'main',
    async (traceId) => {
      const ctxFields = {
        ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx?.caller ? { caller: ctx.caller } : {}),
      };
      const gitdir = host.gitdirFor(root);
      if (!(await pathExists(join(gitdir, 'HEAD')))) {
        shadowEventBus.emitEvent({
          timestamp: Date.now(),
          traceId,
          root,
          scope: 'gc',
          phase: 'finish',
          status: 'warn',
          keptRefs: 0,
          ...ctxFields,
        });
        return null;
      }
      const before = await dirSize(gitdir);

      // Phase 1: 在 root 锁内现查既有 refs/shadow 与最新保活集。
      shadowEventBus.emitEvent({
        timestamp: Date.now(),
        traceId,
        root,
        scope: 'gc',
        phase: 'projectRefs',
        status: 'start',
        ...ctxFields,
      });
      const refsRes = await host.git(
        gitdir,
        root,
        ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/shadow/'],
        { workTree: false },
      );
      if (refsRes.code !== 0) {
        const error = cutText(refsRes.stderr.trim() || `for-each-ref exited with code ${refsRes.code}`, 500);
        shadowEventBus.emitEvent({
          timestamp: Date.now(),
          traceId,
          root,
          scope: 'gc',
          phase: 'projectRefs',
          status: 'error',
          error,
          ...ctxFields,
        });
        throw new Error(`shadow git gc projectRefs failed: ${error}`);
      }
      const existingRefs = new Map<string, string>();
      for (const line of refsRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const sp = trimmed.indexOf(' ');
        if (sp > 0) existingRefs.set(trimmed.slice(0, sp), trimmed.slice(sp + 1));
      }

      // Phase 2: 批量校验保活 hash 存活（单次 cat-file --batch-check + 单次 update-ref --stdin）。
      const resolvedKeep = typeof keepHashes === 'function' ? keepHashes() : keepHashes;
      const hashSet = new Set<string>();
      const skippedHashes: string[] = [];
      const formatValid: string[] = [];
      for (const raw of resolvedKeep) {
        if (!VALID_TREE_HASH_RE.test(raw)) {
          if (!hashSet.has(raw)) {
            hashSet.add(raw);
            skippedHashes.push(`${raw.slice(0, 8)}... (invalid format)`);
          }
          continue;
        }
        const h = raw.toLowerCase();
        if (hashSet.has(h)) continue;
        hashSet.add(h);
        formatValid.push(h);
      }
      const validTrees: string[] = [];
      if (formatValid.length > 0) {
        const checkRes = await host.gitWithInput(
          gitdir,
          root,
          ['cat-file', '--batch-check=%(objecttype) %(objectname)'],
          formatValid.map((h) => `${h}^{tree}\n`).join(''),
          { workTree: false },
        );
        if (checkRes.code !== 0 || checkRes.timedOut) {
          const error = cutText(checkRes.stderr.trim() || `cat-file --batch-check exited with code ${checkRes.code}`, 500);
          shadowEventBus.emitEvent({ timestamp: Date.now(), traceId, root, scope: 'gc', phase: 'createRefs', status: 'error', error, ...ctxFields });
          throw new Error(`shadow git gc batch-check failed: ${error}`);
        }
        const lines = checkRes.stdout.split(/\r?\n/).filter((l) => l.length > 0);
        if (lines.length !== formatValid.length) {
          const error = `cat-file --batch-check returned ${lines.length} lines for ${formatValid.length} hashes`;
          shadowEventBus.emitEvent({ timestamp: Date.now(), traceId, root, scope: 'gc', phase: 'createRefs', status: 'error', error, ...ctxFields });
          throw new Error(`shadow git gc batch-check failed: ${error}`);
        }
        for (let i = 0; i < formatValid.length; i += 1) {
          const h = formatValid[i]!;
          if (lines[i] === `tree ${h}`) validTrees.push(h);
          else skippedHashes.push(`${h.slice(0, 8)}... (non-existent)`);
        }
      }

      const desiredRefs = new Map<string, string>();
      for (const h of validTrees) desiredRefs.set(`refs/shadow/${h}`, h);

      const deleteCommands: string[] = [];
      const upsertCommands: string[] = [];
      let deletedRefs = 0;
      let hasCaseCollision = false;
      for (const [refName, curSha] of existingRefs) {
        const targetSha = desiredRefs.get(refName);
        if (targetSha === undefined) {
          deleteCommands.push(`delete ${refName}`);
          deletedRefs += 1;
          if (desiredRefs.has(refName.toLowerCase())) hasCaseCollision = true;
        } else if (curSha.toLowerCase() !== targetSha) {
          upsertCommands.push(`update ${refName} ${targetSha}`);
        }
      }
      for (const [refName, targetSha] of desiredRefs) {
        if (!existingRefs.has(refName)) upsertCommands.push(`update ${refName} ${targetSha}`);
      }

      const kept = desiredRefs.size;
      const refsUnchanged = deleteCommands.length === 0 && upsertCommands.length === 0;

      // Phase 2.2: 磁盘预检先于改写 refs、清索引与 prune，避免低磁盘跳过时已删掉过期 ref 导致后续 startup GC 误判 refsUnchanged 跳过大包。
      const minFree = host.minFreeBytes();
      if (minFree > 0) {
        const free = host.freeDiskBytes(true);
        const requiredBytes =
          kept === 0 ? GC_EMPTY_MIN_FREE_BYTES : Math.max(minFree, Math.ceil(before * 1.2) + GC_REPACK_HEADROOM_BYTES);
        if (free < requiredBytes) {
          log.warn('changes', 'shadow git gc skipped: insufficient disk space for repack', {
            root,
            keptRefs: kept,
            beforeBytes: before,
            freeBytes: free,
            requiredBytes,
          });
          shadowEventBus.emitEvent({
            timestamp: Date.now(),
            traceId,
            root,
            scope: 'gc',
            phase: 'prune',
            status: 'warn',
            keptRefs: kept,
            beforeBytes: before,
            afterBytes: before,
            reason: 'low-disk-for-gc',
            freeBytes: free,
            requiredBytes,
            ...ctxFields,
          });
          shadowEventBus.emitEvent({
            timestamp: Date.now(),
            traceId,
            root,
            scope: 'gc',
            phase: 'finish',
            status: 'warn',
            keptRefs: kept,
            beforeBytes: before,
            afterBytes: before,
            reason: 'low-disk-for-gc',
            ...ctxFields,
          });
          return { beforeBytes: before, afterBytes: before, skippedLowDisk: true };
        }
      }

      // gc-pending 脏标：一旦改写 refs 或清空 index 即落盘，仅在 git gc --prune=now 真正成功后清除，
      // 防止上次 gc 失败后下次 startup(skipIfUnchanged) 见 refs 已同步而永久跳过大包回收。
      const gcPendingFile = join(gitdir, 'info', 'gc-pending');
      const markGcPending = async (): Promise<void> => {
        await mkdir(join(gitdir, 'info'), { recursive: true }).catch(() => undefined);
        await writeFile(gcPendingFile, `${Date.now()}\n`, 'utf8').catch(() => undefined);
      };

      if (!refsUnchanged) {
        await markGcPending();
        // 大小写不敏感文件系统下，若旧大写 ref 与新小写 ref 撞名，必须先删后建分两批提交防 .lock 撞车。
        const batches = hasCaseCollision ? [deleteCommands, upsertCommands] : [[...deleteCommands, ...upsertCommands]];
        for (const batch of batches) {
          if (batch.length === 0) continue;
          const upd = await host.gitWithInput(
            gitdir,
            root,
            ['update-ref', '--stdin'],
            `${batch.join('\n')}\n`,
            { workTree: false },
          );
          if (upd.code !== 0 || upd.timedOut) {
            const error = cutText(upd.stderr.trim() || `update-ref --stdin exited with code ${upd.code}`, 500);
            shadowEventBus.emitEvent({ timestamp: Date.now(), traceId, root, scope: 'gc', phase: 'createRefs', status: 'error', error, ...ctxFields });
            throw new Error(`shadow git gc update-ref failed: ${error}`);
          }
        }
      }

      shadowEventBus.emitEvent({
        timestamp: Date.now(),
        traceId,
        root,
        scope: 'gc',
        phase: 'createRefs',
        status: skippedHashes.length > 0 ? 'warn' : 'success',
        keptRefs: kept,
        skippedHashes,
        skippedCount: skippedHashes.length,
        ...ctxFields,
      });
      log.info('changes', 'shadow git gc ref projection', {
        root,
        deletedRefs,
        totalRequested: hashSet.size,
        keptRefs: kept,
        skippedCount: skippedHashes.length,
        skippedExamples: skippedHashes.slice(0, 10),
      });

      // Phase 2.75: 零有效保活引用且无在途回合时，清空僵尸 index 以释放被 index 钉死的旧 pack（严守契约 501 不删仓）。
      let indexCleared = false;
      const canClear = kept === 0 && (ctx?.canClearEmptyIndex ? ctx.canClearEmptyIndex() : true);
      if (canClear && (await pathExists(join(gitdir, 'index')))) {
        const preLock = prepareShadowIndexLock(gitdir, root);
        if (!preLock.hadLock) {
          await markGcPending();
          const clr = await host.git(gitdir, root, ['read-tree', '--empty'], { workTree: false });
          if (clr.code === 0) {
            indexCleared = true;
          } else {
            recoverFailedShadowIndexLock(gitdir, root, preLock.hadLock);
            log.warn('changes', 'shadow git gc clear empty index failed; continuing', {
              root,
              stderr: cutText(clr.stderr.trim(), 240),
            });
          }
        }
      }

      // Phase 2.9: 启动维护节流优化 —— 无挂起 gc-pending、未超 maxRepoBytes、refs 无变更且已单包无松散对象时跳过整包重写。
      const maxRepo = host.maxRepoBytes();
      const overRepoLimit = maxRepo > 0 && before > maxRepo;
      if (ctx?.skipIfUnchanged && refsUnchanged && kept > 0 && !indexCleared && !overRepoLimit && !(await pathExists(gcPendingFile))) {
        if (await isAlreadyCompact(host, gitdir, root)) {
          shadowEventBus.emitEvent({
            timestamp: Date.now(),
            traceId,
            root,
            scope: 'gc',
            phase: 'finish',
            status: 'success',
            keptRefs: kept,
            beforeBytes: before,
            afterBytes: before,
            skippedUnchanged: true,
            ...ctxFields,
          });
          return { beforeBytes: before, afterBytes: before, skippedUnchanged: true };
        }
      }

      // Phase 3: prune + 失败即清本轮新产 tmp_pack_*。
      const tmpBefore = await listTmpPackNames(gitdir);
      const r = await host.git(gitdir, root, ['gc', '--prune=now', '--quiet'], {
        timeoutMs: host.gcTimeoutMs(),
        workTree: false,
      });
      if (r.code !== 0) {
        const tmpAfter = await listTmpPackNames(gitdir);
        for (const f of tmpAfter) {
          if (!tmpBefore.has(f)) {
            await unlink(join(gitdir, 'objects', 'pack', f)).catch(() => undefined);
          }
        }
        const error = cutText(r.stderr.trim() || `git gc exited with code ${r.code}`, 500);
        shadowEventBus.emitEvent({
          timestamp: Date.now(),
          traceId,
          root,
          scope: 'gc',
          phase: 'prune',
          status: 'error',
          error,
          ...ctxFields,
        });
        log.warn('changes', 'shadow git gc failed', { root, stderr: cutText(error, 300) });
        throw new Error(`shadow git gc prune failed: ${error}`);
      }
      // 必须等 git gc --prune=now 真正成功后再清 gc-pending 与 skipped-paths，防止 GC 失败时削弱契约 738 防误删护栏或跳过重试。
      await unlink(gcPendingFile).catch(() => undefined);
      if (indexCleared) {
        await host.clearSkippedPaths(gitdir);
      }
      const after = await dirSize(gitdir);
      host.recoverRepoTooLargeIfBelow(root, before, after);

      shadowEventBus.emitEvent({
        timestamp: Date.now(),
        traceId,
        root,
        scope: 'gc',
        phase: 'finish',
        status: 'success',
        keptRefs: kept,
        beforeBytes: before,
        afterBytes: after,
        indexCleared,
        ...ctxFields,
      });
      log.info('changes', 'shadow git gc done', {
        root,
        keptRefs: kept,
        requestedHashes: hashSet.size,
        skippedHashes: skippedHashes.length,
        indexCleared,
        beforeBytes: before,
        afterBytes: after,
        freedBytes: before - after,
      });
      return { beforeBytes: before, afterBytes: after };
    },
    ctx,
  );
}

/** 被打断的 pack 进程留下的 tmp_pack_* 残骸，超过该龄期即视为垃圾可删。 */
export const TMP_PACK_STALE_MS = 24 * 60 * 60 * 1000;

/** 仅汇总 objects/pack/*.pack 字节数（<1ms 非递归快检，供 ensure 前置短路 repo-too-large）。 */
export async function quickPackBytes(gitdir: string): Promise<number> {
  const packDir = join(gitdir, 'objects', 'pack');
  let entries: string[];
  try {
    entries = await readdir(packDir);
  } catch {
    return 0;
  }
  let total = 0;
  for (const name of entries) {
    if (!name.endsWith('.pack')) continue;
    try {
      total += (await stat(join(packDir, name))).size;
    } catch {
      /* ignore */
    }
  }
  return total;
}

/** 清陈旧 tmp_pack_*（被打断的 pack 进程残骸；<1 天的视为在途不动）。 */
export async function cleanStaleTmpPacksInDir(base: string, name: string): Promise<{ removed: number; freedBytes: number }> {
  const packDir = join(base, name, 'objects', 'pack');
  let entries: string[];
  try {
    entries = await readdir(packDir);
  } catch {
    return { removed: 0, freedBytes: 0 };
  }
  let removed = 0;
  let freedBytes = 0;
  for (const f of entries) {
    if (!f.startsWith('tmp_pack_')) continue;
    const full = join(packDir, f);
    try {
      const st = await stat(full);
      if (Date.now() - st.mtimeMs < TMP_PACK_STALE_MS) continue;
      freedBytes += st.size;
      await unlink(full);
      removed += 1;
    } catch {
      /* ignore */
    }
  }
  return { removed, freedBytes };
}

/**
 * 按目录名整仓删除指定影子仓库（孤儿/手动清仓用）。
 * 无条件持 repoName 级串行锁（冷启动同样与 ensure/snapshot/gc 互斥）；锁内复核 canDestroy 消 TOCTOU；
 * 删除失败时仍清 ready/skippedPaths 防缓存中毒，绝不谎报释放字节。
 */
export async function destroyShadowRepoByName(params: {
  base: string;
  name: string;
  lockRepo: <T>(repoKey: string, fn: () => Promise<T>) => Promise<T>;
  collectMatchedRoots: () => string[];
  canDestroy?: () => void;
  onBeforeRemove?: (root: string) => void;
  evictSkippedPaths: (gitdir: string) => void;
  invalidateReady: (root: string) => void;
  resetRootMemory: (root: string, clearRefusal: boolean) => boolean;
  onRecovered?: (root: string) => void;
}): Promise<number> {
  if (typeof params.name !== 'string' || !/^[0-9a-f]{40}$/i.test(params.name)) return 0;
  const key = params.name.toLowerCase();
  const gitdir = join(params.base, key);

  return params.lockRepo(key, async () => {
    params.canDestroy?.();
    for (const r of params.collectMatchedRoots()) params.onBeforeRemove?.(r);
    const existsBefore = await pathExists(gitdir);
    if (!existsBefore) {
      params.evictSkippedPaths(gitdir);
      for (const r of params.collectMatchedRoots()) params.invalidateReady(r);
      return 0;
    }
    const before = await dirSize(gitdir);
    try {
      await rm(gitdir, { recursive: true, force: true });
      if (await pathExists(gitdir)) {
        throw new Error(`failed to remove shadow repo ${key}`);
      }
    } catch (err) {
      // 部分删除失败（如 Windows EBUSY）仍必须失效 ready/skippedPaths，防止后续 ensure 命中残缺缓存；不发 onRecovered。
      params.evictSkippedPaths(gitdir);
      for (const r of params.collectMatchedRoots()) params.invalidateReady(r);
      throw err;
    }
    params.evictSkippedPaths(gitdir);
    for (const r of params.collectMatchedRoots()) {
      if (params.resetRootMemory(r, true)) params.onRecovered?.(r);
    }
    return before;
  });
}

/**
 * 清扫孤儿影子仓库与活仓陈旧 `tmp_pack_*`（逐仓容错：单仓删除遇 EBUSY/权限异常仅记 warn 并继续清扫其余仓）。
 * 跳过当前有在途回合/回退/换根作业的仓，大小写无关匹配 liveNames。
 */
export async function sweepShadowRepos(params: {
  liveRoots: ReadonlySet<string>;
  removeOrphans: boolean;
  listRepos: () => Promise<string[]>;
  hasActiveWorkForRepo: (name: string) => boolean;
  destroyRepo: (name: string) => Promise<number>;
  cleanStaleTmpPacks: (name: string) => Promise<{ removed: number; freedBytes: number }>;
}): Promise<{ removedRepos: number; removedTmpPacks: number; freedBytes: number; removedRepoNames: string[] }> {
  const liveNames = new Set<string>();
  for (const root of params.liveRoots) {
    if (root) liveNames.add(shadowRepoNameFor(root));
  }
  let removedTmpPacks = 0;
  let freedBytes = 0;
  const removedRepoNames: string[] = [];
  for (const name of await params.listRepos()) {
    const key = name.toLowerCase();
    if (params.removeOrphans && !liveNames.has(key)) {
      if (params.hasActiveWorkForRepo(key)) {
        log.warn('changes', 'shadow sweep skipped orphan repo with active turn/revert work', { name: key });
        continue;
      }
      try {
        const freed = await params.destroyRepo(name);
        if (freed > 0) {
          freedBytes += freed;
          removedRepoNames.push(key);
        }
      } catch (err) {
        log.warn('changes', 'shadow sweep destroyRepo failed; continuing', { name: key }, err instanceof Error ? err : undefined);
      }
    } else {
      try {
        const t = await params.cleanStaleTmpPacks(name);
        removedTmpPacks += t.removed;
        freedBytes += t.freedBytes;
      } catch (err) {
        log.warn('changes', 'shadow sweep cleanStaleTmpPacks failed; continuing', { name: key }, err instanceof Error ? err : undefined);
      }
    }
  }
  return { removedRepos: removedRepoNames.length, removedTmpPacks, freedBytes, removedRepoNames };
}

/**
 * 宿主删除并完成 worktree.cleanup 后：若检出目录已物理移除，仅靠 cwd 残留指向该路径的已终态派生会话
 * （赛马角色/XAgent，无 meta.worktree）不得继续保活该死 worktree 的影子仓库（根治 cs-1118-* 泄漏）。
 */
export async function destroyCleanedWorktreeShadowRoots(params: {
  wt: SessionWorktree;
  remainingSessions: Iterable<{ meta: SessionMeta }>;
  remainingRootKeys: ReadonlySet<string>;
  allRootsOf: (meta: SessionMeta) => string[];
  policyOf: (meta: Pick<SessionMeta, 'raceId' | 'sidechat' | 'derivedKind'>) => SessionPolicy;
  isDispatching: (sessionId: string) => boolean;
  undoingSessions: ReadonlySet<string>;
  compactingSessions?: ReadonlySet<string>;
  destroyRoot: (root: string) => Promise<void>;
}): Promise<void> {
  const liveNonDerivedRootKeys = new Set<string>();
  const deadDerivedRoots: string[] = [];
  for (const x of params.remainingSessions) {
    const busy = isSessionArchiveBlocked({
      status: x.meta.status,
      dispatching: params.isDispatching(x.meta.id),
      undoing: params.undoingSessions.has(x.meta.id),
      compacting: params.compactingSessions?.has(x.meta.id) === true,
    });
    const isDeadDerived = !x.meta.worktree && params.policyOf(x.meta).familyLinked && !busy;
    if (isDeadDerived) {
      for (const r of params.allRootsOf(x.meta)) deadDerivedRoots.push(r);
      continue;
    }
    for (const r of params.allRootsOf(x.meta)) liveNonDerivedRootKeys.add(pathKeyOf(r));
  }
  const destroyedRepos = new Set<string>();
  for (const entry of params.wt.entries) {
    if (!entry.path) continue;
    const missing = await lstat(entry.path).then(
      () => false,
      (err: NodeJS.ErrnoException) => err?.code === 'ENOENT' || err?.code === 'ENOTDIR',
    );
    if (!missing) continue;
    const candidates: string[] = [entry.path];
    if (entry.relCwd) candidates.push(join(entry.path, ...entry.relCwd.split('/')));
    for (const r of deadDerivedRoots) {
      if (isPathWithin(r, entry.path)) candidates.push(r);
    }
    for (const candidate of candidates) {
      const key = pathKeyOf(candidate);
      const repoId = shadowRepoNameFor(candidate);
      if (destroyedRepos.has(repoId) || !params.remainingRootKeys.has(key) || liveNonDerivedRootKeys.has(key)) continue;
      destroyedRepos.add(repoId);
      await params.destroyRoot(candidate).catch(() => undefined);
    }
  }
}
