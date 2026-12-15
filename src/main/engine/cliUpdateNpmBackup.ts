/**
 * cliUpdateNpmBackup — 同 prefix npm 全局升级互斥锁 + 本地离线快照备份 / 完整恢复。
 *
 * 解决两类根因故障（2026-12-15 实测日志事故）：
 *   1. 多个引擎（opencode / kimi / dsh / codex）共用同一个 npm 全局 `prefix` 时若并发执行
 *      `npm install -g --prefix <P>` 或回退，会在 `<P>/node_modules` 与 bin shim 上互相踩踏，
 *      引发 2 分钟停滞超时与半拆包残留。同一 prefix 必须经 FIFO 异步互斥锁严格串行。
 *   2. npm 升级中途超时强杀（`taskkill /T /F`）会在 `@npmcli/arborist` `reify` 半途中留下
 *      半拆包目录（只剩 docs/node_modules，package.json 等被移入 `.pkg-<hash>` 临时目录，
 *      bin shim 已被删）；断网/超时期间若仅靠重新联网 `npm install -g pkg@from` 会再次超时失败。
 *      升级/用户回退前先在同一文件系统做本地包目录 + bin shim 完整快照，失败时清掉残留并
 *      离线原子恢复，不留半拆状态与缺损 shim。
 */
import {
  access,
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { log } from '../log/logger';
import { pathKeyOf } from '../util/pathFlavor';
import { STALE_ARTIFACT_MS, type NpmUpdatePlan } from './cliUpdateState';

const BACKUP_DIR_NAME = '.cyberslots-cli-backups';
let backupSeq = 0;

// --------------------------------------------------------- 同 prefix 互斥锁

interface PrefixWaiter {
  cancelled: boolean;
  wake: () => void;
}

const prefixQueues = new Map<string, PrefixWaiter[]>();

export function npmPrefixLockKey(prefix: string): string {
  return pathKeyOf(prefix.trim());
}

/** 仅供单测重置内部队列状态。 */
export function resetNpmPrefixLocks(): void {
  prefixQueues.clear();
}

export class NpmPrefixWaitCancelledError extends Error {
  constructor(prefix: string) {
    super(`Cancelled while waiting for npm prefix lock: ${prefix}`);
    this.name = 'NpmPrefixWaitCancelledError';
  }
}

/**
 * 对同一个 npm 全局 `prefix` 串行化（FIFO）执行升级或回退操作。
 * 等待锁期间支持通过 `onWaitRegister` 注册唤醒回调，用户取消时立即退出等待而非干等前面任务。
 */
export async function withNpmPrefixLock<T>(
  prefix: string,
  opts: {
    isCancelled?: () => boolean;
    onWaitRegister?: (cancelWait: () => void) => void;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const key = npmPrefixLockKey(prefix);
  if (!key) return fn();

  const queue = prefixQueues.get(key);
  if (!queue) {
    // 队列头占槽（索引 0 不消费 wake，后续 waiter 排队）
    prefixQueues.set(key, [{ cancelled: false, wake: () => undefined }]);
  } else {
    if (opts.isCancelled?.()) throw new NpmPrefixWaitCancelledError(prefix);
    await new Promise<void>((resolve, reject) => {
      const waiter: PrefixWaiter = {
        cancelled: false,
        wake: () => {
          if (waiter.cancelled) reject(new NpmPrefixWaitCancelledError(prefix));
          else resolve();
        },
      };
      queue.push(waiter);
      opts.onWaitRegister?.(() => {
        if (waiter.cancelled) return;
        waiter.cancelled = true;
        const q = prefixQueues.get(key);
        if (q) {
          const idx = q.indexOf(waiter);
          // 仅从等待席（idx > 0）移除并立即失败唤醒；holder 不会触发此回调。
          if (idx > 0) {
            q.splice(idx, 1);
            reject(new NpmPrefixWaitCancelledError(prefix));
          }
        }
      });
    });
  }

  try {
    return await fn();
  } finally {
    const q = prefixQueues.get(key);
    if (q) {
      q.shift();
      while (q.length > 0 && q[0]!.cancelled) {
        q.shift();
      }
      if (q.length === 0) {
        prefixQueues.delete(key);
      } else {
        // 唤醒下一位正式持有者（仍占 q[0] 槽位直到其 finally）。
        q[0]!.wake();
      }
    }
  }
}

// --------------------------------------------------------- 异步文件系统与路径辅助

async function existsAsync(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function lstatSafe(p: string) {
  try {
    return await lstat(p);
  } catch {
    return undefined;
  }
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

function packageSegments(packageName: string): string[] {
  return packageName.split('/').filter((s) => s.length > 0 && s !== '.' && s !== '..');
}

function defaultBinName(packageName: string): string {
  const segs = packageSegments(packageName);
  return segs[segs.length - 1] ?? '';
}

function sanitizeBinName(raw: string): string | undefined {
  const clean = basename(raw.trim());
  if (!clean || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\')) {
    return undefined;
  }
  return clean;
}

function candidatePackageRoots(prefix: string, packageName: string): string[] {
  const segs = packageSegments(packageName);
  if (segs.length === 0) return [];
  const winStyle = join(prefix, 'node_modules', ...segs);
  const posixStyle = join(prefix, 'lib', 'node_modules', ...segs);
  return process.platform === 'win32' ? [winStyle, posixStyle] : [posixStyle, winStyle];
}

export async function resolveNpmPackageRoot(prefix: string, packageName: string): Promise<string | undefined> {
  const candidates = candidatePackageRoots(prefix, packageName);
  for (const dir of candidates) {
    if (await existsAsync(join(dir, 'package.json'))) return dir;
  }
  for (const dir of candidates) {
    if (await existsAsync(dir)) return dir;
  }
  return undefined;
}

function candidateBinDirs(prefix: string): string[] {
  const posixBin = join(prefix, 'bin');
  return process.platform === 'win32' ? [prefix, posixBin] : [posixBin];
}

function shimExtensions(): string[] {
  return process.platform === 'win32' ? ['', '.cmd', '.ps1'] : [''];
}

function collectBinNames(
  packageName: string,
  pkgJson: { bin?: unknown },
  extraCommand?: string,
): string[] {
  const names = new Set<string>();
  const def = sanitizeBinName(defaultBinName(packageName));
  if (def) names.add(def);

  if (typeof pkgJson.bin === 'string') {
    if (def) names.add(def);
  } else if (pkgJson.bin && typeof pkgJson.bin === 'object' && !Array.isArray(pkgJson.bin)) {
    for (const key of Object.keys(pkgJson.bin as Record<string, unknown>)) {
      const clean = sanitizeBinName(key);
      if (clean) names.add(clean);
    }
  }

  if (extraCommand) {
    const base = basename(extraCommand.trim()).replace(/\.(cmd|ps1|bat|exe)$/i, '');
    const clean = sanitizeBinName(base);
    if (clean) names.add(clean);
  }

  return [...names];
}

// --------------------------------------------------------- 重试删除与 Arborist 残留清理

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function retryFsOp(op: () => Promise<void>, retryCodes: RegExp, attempts = 12): Promise<void> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      await op();
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!retryCodes.test(code) || i === attempts - 1) break;
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function rmWithRetry(target: string): Promise<void> {
  if (!(await existsAsync(target)) && !(await lstatSafe(target))) return;
  await retryFsOp(
    () => rm(target, { recursive: true, force: true }),
    /^(EBUSY|EPERM|EACCES|EAGAIN|ENOTEMPTY)$/,
  );
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  await retryFsOp(() => rename(from, to), /^(EBUSY|EPERM|EACCES|EAGAIN)$/);
}

/**
 * 清理 `@npmcli/arborist` `reify` 中途被强杀后留下的临时退役目录（如 `.dsh-a1B2c3D4`）
 * 以及同名 bin shim 的 `.bin-xxxxxxxx` 残留；`includeBrokenPackageRoot=true` 时还会移除
 * 缺损 `package.json` 的半拆包目录。
 */
export async function cleanArboristPackageArtifacts(opts: {
  prefix: string;
  packageName: string;
  binNames?: readonly string[];
  extraCommand?: string;
  includeBrokenPackageRoot?: boolean;
}): Promise<number> {
  let removed = 0;
  const roots = candidatePackageRoots(opts.prefix, opts.packageName);
  const pkgBase = defaultBinName(opts.packageName);

  for (const pkgRoot of roots) {
    const parent = dirname(pkgRoot);
    if (pkgBase && (await existsAsync(parent))) {
      const retirePattern = new RegExp(`^\\.${escapeRegExp(pkgBase)}-[A-Za-z0-9]{1,12}$`);
      for (const name of await safeReaddir(parent)) {
        if (!retirePattern.test(name)) continue;
        await rmWithRetry(join(parent, name)).catch(() => undefined);
        removed += 1;
      }
    }
    if (
      opts.includeBrokenPackageRoot &&
      (await existsAsync(pkgRoot)) &&
      !(await existsAsync(join(pkgRoot, 'package.json')))
    ) {
      await rmWithRetry(pkgRoot).catch(() => undefined);
      removed += 1;
    }
  }

  const bins = new Set<string>(opts.binNames ?? []);
  if (pkgBase) bins.add(pkgBase);
  if (opts.extraCommand) {
    const clean = sanitizeBinName(basename(opts.extraCommand.trim()).replace(/\.(cmd|ps1|bat|exe)$/i, ''));
    if (clean) bins.add(clean);
  }

  const exts = shimExtensions();
  for (const binDir of candidateBinDirs(opts.prefix)) {
    if (!(await existsAsync(binDir))) continue;
    const entries = await safeReaddir(binDir);
    for (const bin of bins) {
      for (const ext of exts) {
        const retirePattern = new RegExp(`^\\.${escapeRegExp(`${bin}${ext}`)}-[A-Za-z0-9]{1,12}$`);
        for (const entry of entries) {
          if (!retirePattern.test(entry)) continue;
          await rmWithRetry(join(binDir, entry)).catch(() => undefined);
          removed += 1;
        }
      }
    }
  }

  return removed;
}

// --------------------------------------------------------- 本地快照备份与原子恢复

export interface NpmShimBackupEntry {
  targetPath: string;
  kind: 'symlink' | 'file';
  /** `kind === 'symlink'` 时为 readlink 原始目标。 */
  symlinkTarget?: string;
  /** `kind === 'file'` 时为备份副本路径。 */
  backupFile?: string;
  mode?: number;
}

export interface NpmPackageBackupSnapshot {
  backupDir: string;
  prefix: string;
  packageName: string;
  packageRoot: string;
  backupPackageDir: string;
  expectedVersion?: string;
  binNames: string[];
  shims: NpmShimBackupEntry[];
}

async function pruneOldNpmBackups(prefix: string): Promise<void> {
  const root = join(prefix, BACKUP_DIR_NAME);
  if (!(await existsAsync(root))) return;
  const now = Date.now();
  for (const name of await safeReaddir(root)) {
    const full = join(root, name);
    try {
      const st = await stat(full);
      if (now - st.mtimeMs > STALE_ARTIFACT_MS) {
        await rm(full, { recursive: true, force: true });
      }
    } catch {
      /* 忽略过期备份清理失败 */
    }
  }
}

/**
 * 升级 / 回退前为 npm 全局包目录及全部关联 bin shim 制作同文件系统独立快照。
 * 若本地尚无完整 `package.json`（如测试 mock 假路径或已被破坏）则静默返回 `undefined`。
 */
export async function createNpmPackageBackup(
  plan: Pick<NpmUpdatePlan, 'prefix' | 'package' | 'from'> & { command?: string },
): Promise<NpmPackageBackupSnapshot | undefined> {
  if (!plan.prefix || !plan.package) return undefined;
  const packageRoot = await resolveNpmPackageRoot(plan.prefix, plan.package);
  if (!packageRoot) return undefined;
  const pkgJsonPath = join(packageRoot, 'package.json');
  if (!(await existsAsync(pkgJsonPath))) return undefined;

  let pkgJson: { version?: unknown; bin?: unknown } = {};
  try {
    pkgJson = JSON.parse(await readFile(pkgJsonPath, 'utf8')) as { version?: unknown; bin?: unknown };
  } catch {
    return undefined;
  }

  const binNames = collectBinNames(plan.package, pkgJson, plan.command);
  const safePkg = plan.package.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const safeVer = (typeof pkgJson.version === 'string' ? pkgJson.version : plan.from ?? 'unknown').replace(/[^a-zA-Z0-9._-]+/g, '_');
  const backupRoot = join(plan.prefix, BACKUP_DIR_NAME);
  const backupDir = join(backupRoot, `${safePkg}-${safeVer}-${process.pid}-${Date.now()}-${++backupSeq}`);
  const backupPackageDir = join(backupDir, 'package');
  const backupShimsDir = join(backupDir, 'shims');

  try {
    await pruneOldNpmBackups(plan.prefix);
    await mkdir(backupDir, { recursive: true });
    await cp(packageRoot, backupPackageDir, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });

    const shims: NpmShimBackupEntry[] = [];
    const exts = shimExtensions();
    let shimIdx = 0;
    for (const binDir of candidateBinDirs(plan.prefix)) {
      for (const binName of binNames) {
        for (const ext of exts) {
          const targetPath = join(binDir, `${binName}${ext}`);
          const st = await lstatSafe(targetPath);
          if (!st) continue;
          if (st.isSymbolicLink()) {
            const symlinkTarget = await readlink(targetPath);
            shims.push({ targetPath, kind: 'symlink', symlinkTarget });
          } else if (st.isFile()) {
            await mkdir(backupShimsDir, { recursive: true });
            const backupFile = join(backupShimsDir, `${++shimIdx}-${binName}${ext}`);
            await cp(targetPath, backupFile, { preserveTimestamps: true });
            shims.push({ targetPath, kind: 'file', backupFile, mode: st.mode & 0o777 });
          }
        }
      }
    }

    return {
      backupDir,
      prefix: plan.prefix,
      packageName: plan.package,
      packageRoot,
      backupPackageDir,
      expectedVersion: typeof pkgJson.version === 'string' ? pkgJson.version : plan.from,
      binNames,
      shims,
    };
  } catch (err) {
    log.warn('engine.update', 'failed to snapshot npm package before upgrade', {
      package: plan.package,
      prefix: plan.prefix,
      error: err instanceof Error ? err.message : String(err),
    });
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    return undefined;
  }
}

export async function cleanupNpmPackageBackup(snapshot: NpmPackageBackupSnapshot | undefined): Promise<void> {
  if (!snapshot) return;
  await rm(snapshot.backupDir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * 检测升级/回退失败后本地包目录或 bin shim 是否已处于半拆或缺损状态（缺 package.json、
 * 存在 Arborist `.pkg-*` 临时退役目录、或原有 bin shim 丢失）。
 */
export async function hasBrokenNpmInstallState(snapshot: NpmPackageBackupSnapshot): Promise<boolean> {
  if (!(await existsAsync(join(snapshot.packageRoot, 'package.json')))) return true;
  for (const shim of snapshot.shims) {
    if (!(await lstatSafe(shim.targetPath))) return true;
  }
  const parent = dirname(snapshot.packageRoot);
  const pkgBase = defaultBinName(snapshot.packageName);
  if (pkgBase && (await existsAsync(parent))) {
    const retirePattern = new RegExp(`^\\.${escapeRegExp(pkgBase)}-[A-Za-z0-9]{1,12}$`);
    for (const entry of await safeReaddir(parent)) {
      if (retirePattern.test(entry)) return true;
    }
  }
  return false;
}

/**
 * 离线原子恢复本地 npm 包目录与全套 bin shim：
 *   1. 清掉 Arborist `.pkg-*` 残留目录与半拆 `packageRoot`；
 *   2. 先把快照复制到同级暂存目录，再 rename 落回 `packageRoot`（即使恢复途中遇锁也不损坏源快照）；
 *   3. 逐一原子重建所有已备份的 bin symlink / shim 脚本；
 *   4. 校验 `package.json` 版本与全部 shim 就位后再清理备份。
 */
export async function restoreNpmPackageBackup(
  snapshot: NpmPackageBackupSnapshot,
  expectedVersion?: string,
): Promise<void> {
  if (!(await existsAsync(join(snapshot.backupPackageDir, 'package.json')))) {
    throw new Error(`npm backup snapshot missing package.json: ${snapshot.backupPackageDir}`);
  }

  await cleanArboristPackageArtifacts({
    prefix: snapshot.prefix,
    packageName: snapshot.packageName,
    binNames: snapshot.binNames,
    includeBrokenPackageRoot: false,
  });

  const pkgParent = dirname(snapshot.packageRoot);
  await mkdir(pkgParent, { recursive: true });
  const stagePkg = join(pkgParent, `.${basename(snapshot.packageRoot)}.restore-${process.pid}-${Date.now()}-${++backupSeq}`);

  try {
    await cp(snapshot.backupPackageDir, stagePkg, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });
    await rmWithRetry(snapshot.packageRoot);
    await renameWithRetry(stagePkg, snapshot.packageRoot);

    for (const shim of snapshot.shims) {
      const shimParent = dirname(shim.targetPath);
      await mkdir(shimParent, { recursive: true });
      const stageShim = join(shimParent, `.${basename(shim.targetPath)}.restore-${process.pid}-${Date.now()}-${++backupSeq}`);
      try {
        await rmWithRetry(shim.targetPath);
        if (shim.kind === 'symlink' && shim.symlinkTarget !== undefined) {
          await symlink(shim.symlinkTarget, stageShim);
          await renameWithRetry(stageShim, shim.targetPath);
        } else if (shim.kind === 'file' && shim.backupFile) {
          await cp(shim.backupFile, stageShim, { preserveTimestamps: true });
          if (process.platform !== 'win32' && shim.mode !== undefined) {
            await chmod(stageShim, shim.mode).catch(() => undefined);
          }
          await renameWithRetry(stageShim, shim.targetPath);
        }
      } catch (shimErr) {
        await rm(stageShim, { force: true }).catch(() => undefined);
        throw shimErr;
      }
    }

    // 校验恢复完整性：package.json 可读、版本一致、全部原有 shim 就位
    const restoredPkgJson = join(snapshot.packageRoot, 'package.json');
    if (!(await existsAsync(restoredPkgJson))) {
      throw new Error(`restored package missing package.json: ${restoredPkgJson}`);
    }
    const parsed = JSON.parse(await readFile(restoredPkgJson, 'utf8')) as { version?: unknown };
    const wantVer = expectedVersion ?? snapshot.expectedVersion;
    if (wantVer && typeof parsed.version === 'string' && parsed.version !== wantVer) {
      throw new Error(`restored package version mismatch: got ${parsed.version}, expected ${wantVer}`);
    }
    for (const shim of snapshot.shims) {
      if (!(await lstatSafe(shim.targetPath))) {
        throw new Error(`restored shim missing: ${shim.targetPath}`);
      }
    }
  } catch (err) {
    await rm(stagePkg, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}
