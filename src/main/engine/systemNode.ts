import { spawnSync } from 'node:child_process';
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

import { spawnProbe } from './spawnProbe';

import { darwinManagedNodeBinDirs, resolveNpmConfigPrefix } from '../platform/loginShellPath';
import { pathEntriesFor } from '../platform/processEnv';
import { pathKeyOf } from '../util/pathFlavor';

const SYSTEM_NODE_CACHE_TTL_MS = 15_000;
const NODE_PROBE_TIMEOUT_MS = 800;
const MAX_PROBE_COUNT = 4;
const MAX_PROBE_BUDGET_MS = 2_500;
const NODE_VERSION_RE = /^v?\d+\.\d+\.\d+(?:[-+.\w]*)?$/m;
// 按 cacheKey 隔离的多槽 TTL 表（envVar 未设时共享默认 '' 槽，自定义 envVar 互不驱逐）。
const nodeEntries = new Map<string, { value: string | null; at: number }>();
const nodeInFlight = new Map<string, Promise<string | undefined>>();
const MAX_NODE_ENTRIES = 16;

function nodeCacheKey(customEnvVar?: string): { envVal: string; key: string } {
  const envVal = customEnvVar ? (process.env[customEnvVar]?.trim() ?? '') : '';
  return { envVal, key: envVal ? `${customEnvVar}=${envVal}` : '' };
}

function writeNodeEntry(key: string, value: string | null, at: number): void {
  if (nodeEntries.size >= MAX_NODE_ENTRIES && !nodeEntries.has(key)) {
    const oldest = nodeEntries.keys().next().value;
    if (oldest !== undefined) nodeEntries.delete(oldest);
  }
  nodeEntries.set(key, { value, at });
}

/** 候选探测的可注入面：平台 / 环境 / 自身可执行文件 / 文件存在性 / 版本探针。
 *  公开入口 `resolveSystemNode` 用宿主默认值；测试据此覆盖 Windows/POSIX 分支
 *  而不需要改 `process.platform` 或真的安装 Node。 */
export interface SystemNodeLookupOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  fileExists?: (path: string) => boolean;
  readDir?: (path: string) => string[];
  probeVersion?: (path: string) => boolean;
  probeTimeoutMs?: number;
  customEnvVar?: string;
}

function defaultIsExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform !== 'win32') {
      accessSync(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function defaultProbeNodeVersion(candidate: string, timeoutMs = NODE_PROBE_TIMEOUT_MS): boolean {
  const proc = spawnSync(candidate, ['-p', 'process.versions.node'], {
    encoding: 'utf8',
    timeout: Math.max(1, Math.min(NODE_PROBE_TIMEOUT_MS, timeoutMs)),
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  return proc.status === 0 && NODE_VERSION_RE.test((proc.stdout ?? '').trim());
}

/**
 * 寻找系统已安装的 Node.js 运行时（非 Electron 自带的 process.execPath）。
 *
 * 查找顺序：
 * 1. 显式指定的逃生门环境变量（如 KIMI_NODE / DSH_NODE / NODE_PATH）
 * 2. PATH 环境变量扫描（查找 node.exe / node，排除当前 Electron 可执行文件）
 * 3. Windows 平台常见标准安装路径（如 %ProgramFiles%\nodejs\node.exe）
 *
 * 适用场景：
 * 某些 CLI（如 kimi-code 0.40+ 顶层 import 的 node:zlib createZstdDecompress，要求 Node ≥21.7/22+；
 * 或 dsh 源码树模式要求 Node ≥24.9，0.2.1-rc.2 起根 engines 收窄）在 Electron 内置的老版本 Node（如 Electron 33 的 Node 20.18）
 * 下会因缺少新原生 API 产生 SyntaxError/Crash 并瞬间断开 ACP 连接，必须由系统独立安装的现代 Node 运行。
 */
function canonicalComparable(p: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') return pathKeyOf(p);
  // POSIX 候选即使运行在 Windows 测试宿主上，也必须按 POSIX 大小写敏感、`/` 分隔符比较。
  const cleaned = p.replace(/\/+$/, '') || '/';
  return cleaned.startsWith('/') ? posix.resolve(cleaned) : posix.normalize(cleaned);
}

function sameExecutable(a: string, b: string, platform: NodeJS.Platform): boolean {
  if ((process.platform === 'win32') === (platform === 'win32')) {
    try {
      return canonicalComparable(realpathSync.native(a), platform) === canonicalComparable(realpathSync.native(b), platform);
    } catch {
      return canonicalComparable(a, platform) === canonicalComparable(b, platform);
    }
  }
  return canonicalComparable(a, platform) === canonicalComparable(b, platform);
}

export function resolveSystemNode(customEnvVar?: string, probeTimeoutMs?: number): string | undefined {
  const now = Date.now();
  const { key: cacheKey } = nodeCacheKey(customEnvVar);
  const hit = nodeEntries.get(cacheKey);
  if (hit && now - hit.at < SYSTEM_NODE_CACHE_TTL_MS) {
    if (hit.value === null || defaultIsExecutableFile(hit.value, process.platform)) {
      return hit.value ?? undefined;
    }
  }
  const found = findSystemNode({
    customEnvVar,
    ...(probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
  });
  if (found !== null || probeTimeoutMs === undefined) {
    writeNodeEntry(cacheKey, found, now);
  }
  return found ?? undefined;
}

/** 仅供单元测试与登录壳环境刷新重置缓存。 */
export function clearSystemNodeCache(): void {
  nodeEntries.clear();
  nodeInFlight.clear();
}

async function isExecutableFileAsync(candidate: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await stat(candidate)).isFile()) return false;
    if (platform !== 'win32') await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 异步双轨解析系统 Node（与 resolveSystemNode 共享按 key 隔离的多槽 TTL 表 + 单飞，零 spawnSync 阻塞）。 */
export async function resolveSystemNodeAsync(customEnvVar?: string, probeTimeoutMs?: number): Promise<string | undefined> {
  const now = Date.now();
  const { envVal, key: cacheKey } = nodeCacheKey(customEnvVar);
  const hit = nodeEntries.get(cacheKey);
  if (hit && now - hit.at < SYSTEM_NODE_CACHE_TTL_MS) {
    if (hit.value === null || (await isExecutableFileAsync(hit.value, process.platform))) {
      return hit.value ?? undefined;
    }
  }
  const existing = nodeInFlight.get(cacheKey);
  if (existing) return existing;

  const startedAt = Date.now();
  const budgetMs =
    probeTimeoutMs !== undefined
      ? Math.max(1, Math.min(MAX_PROBE_BUDGET_MS, probeTimeoutMs))
      : MAX_PROBE_BUDGET_MS;

  const run = (async (): Promise<string | undefined> => {
    const candidates: string[] = [];
    if (envVal) candidates.push(envVal);
    const ops = process.platform === 'win32' ? win32 : posix;
    const exe = process.platform === 'win32' ? 'node.exe' : 'node';
    for (const dir of pathEntriesFor(process.env, process.platform)) {
      candidates.push(ops.join(dir, exe));
    }
    if (process.platform === 'darwin') {
      const home = process.env.HOME?.trim() || homedir();
      const npmPrefix = resolveNpmConfigPrefix(home, process.env);
      candidates.push(
        '/opt/homebrew/bin/node',
        '/opt/homebrew/opt/node@22/bin/node',
        '/opt/homebrew/opt/node@20/bin/node',
        '/usr/local/bin/node',
        '/opt/local/bin/node',
        ...(npmPrefix ? [ops.join(npmPrefix, 'bin', 'node')] : []),
        ops.join(home, '.local', 'node', 'bin', 'node'),
        ops.join(home, '.volta', 'bin', 'node'),
        ops.join(home, '.local', 'share', 'mise', 'shims', 'node'),
        ops.join(home, '.asdf', 'shims', 'node'),
        ...darwinManagedNodeBinDirs(home, process.env).map((dir) => ops.join(dir, exe)),
      );
    }
    if (process.platform === 'win32') {
      candidates.push(
        ops.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe'),
        ops.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
      );
    }

    const seen = new Set<string>();
    let found: string | null = null;
    let probesUsed = 0;
    let budgetExhausted = false;
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      const isExplicit = Boolean(envVal && candidate === envVal);
      if (!isExplicit && sameExecutable(candidate, process.execPath, process.platform)) continue;
      if (!(await isExecutableFileAsync(candidate, process.platform))) continue;
      const remaining = budgetMs - (Date.now() - startedAt);
      if (probesUsed >= MAX_PROBE_COUNT || remaining <= 0) {
        budgetExhausted = true;
        break;
      }
      probesUsed += 1;
      const perProbeMs = Math.max(1, Math.min(NODE_PROBE_TIMEOUT_MS, remaining));
      const res = await spawnProbe(
        {
          command: candidate,
          args: ['-p', 'process.versions.node'],
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        },
        perProbeMs,
      );
      if (res.timedOut || res.aborted) {
        budgetExhausted = true;
      }
      if (res.status === 0 && NODE_VERSION_RE.test(res.stdout.trim())) {
        found = candidate;
        break;
      }
    }
    // 命中或已穷尽全部候选时写入完整负缓存，防止无 Node 机器上后续同步调用再次触发 2.5s spawnSync；
    // 仅在探针预算耗尽未扫完候选时写入 3s 短负缓存，既护住同一 fast 拍不回退 spawnSync 又允许很快重探。
    if (found !== null || !budgetExhausted || probeTimeoutMs === undefined) {
      writeNodeEntry(cacheKey, found, Date.now());
    } else {
      writeNodeEntry(cacheKey, null, Date.now() - Math.max(0, SYSTEM_NODE_CACHE_TTL_MS - 3_000));
    }
    return found ?? undefined;
  })().finally(() => {
    if (nodeInFlight.get(cacheKey) === run) nodeInFlight.delete(cacheKey);
  });
  nodeInFlight.set(cacheKey, run);
  return run;
}

/**
 * 按注入的平台/env 探测系统 Node 候选（纯查表，不做缓存）。
 *
 * 自身排除先比较 realpath，软链到 Electron 的候选也不能冒充独立 Node。
 * 真实磁盘模式按「常规文件 + POSIX 可执行权限 + 总预算内 `process.versions.node` 探针」过滤坏链与空 shim。
 */
export function findSystemNode(options: SystemNodeLookupOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;

  const ops = platform === 'win32' ? win32 : posix;
  const exe = platform === 'win32' ? 'node.exe' : 'node';
  const startedAt = Date.now();
  const budgetMs =
    options.probeTimeoutMs !== undefined
      ? Math.max(1, Math.min(MAX_PROBE_BUDGET_MS, options.probeTimeoutMs))
      : MAX_PROBE_BUDGET_MS;
  let probesUsed = 0;
  const usable = (candidate: string, allowExplicitSelf = false): boolean => {
    if (!allowExplicitSelf && sameExecutable(candidate, execPath, platform)) return false;
    if (options.fileExists) {
      if (!options.fileExists(candidate)) return false;
      return options.probeVersion ? options.probeVersion(candidate) : true;
    }
    if (!defaultIsExecutableFile(candidate, platform)) return false;
    if (probesUsed >= MAX_PROBE_COUNT || Date.now() - startedAt >= budgetMs) {
      return false;
    }
    probesUsed += 1;
    if (options.probeVersion) return options.probeVersion(candidate);
    return defaultProbeNodeVersion(candidate, budgetMs - (Date.now() - startedAt));
  };

  if (options.customEnvVar) {
    const fromEnv = env[options.customEnvVar]?.trim();
    if (fromEnv && usable(fromEnv, true)) return fromEnv;
  }

  for (const dir of pathEntriesFor(env, platform)) {
    const candidate = ops.join(dir, exe);
    // 排除指向 Electron 自身（例如在某些特殊环境下 Electron.exe 伪装或链接为 node）
    if (usable(candidate)) return candidate;
  }

  if (platform === 'darwin') {
    const home = env.HOME?.trim();
    const readDir =
      options.readDir ??
      ((p: string) => {
        try {
          return readdirSync(p);
        } catch {
          return [];
        }
      });
    const npmPrefix = resolveNpmConfigPrefix(home, env);
    const darwinCandidates = [
      '/opt/homebrew/bin/node',
      '/opt/homebrew/opt/node@22/bin/node',
      '/opt/homebrew/opt/node@20/bin/node',
      '/usr/local/bin/node',
      '/opt/local/bin/node',
      ...(npmPrefix ? [ops.join(npmPrefix, 'bin', 'node')] : []),
      ...(home
        ? [
            ops.join(home, '.local', 'node', 'bin', 'node'),
            ops.join(home, '.volta', 'bin', 'node'),
            ops.join(home, '.local', 'share', 'mise', 'shims', 'node'),
            ops.join(home, '.asdf', 'shims', 'node'),
            ...darwinManagedNodeBinDirs(home, env, readDir).map((dir) => ops.join(dir, exe)),
          ]
        : []),
    ];
    for (const candidate of darwinCandidates) {
      if (usable(candidate)) return candidate;
    }
  }

  if (platform === 'win32') {
    const pf = ops.join(env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe');
    if (usable(pf)) return pf;
    const pfX86 = ops.join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe');
    if (usable(pfX86)) return pfX86;
  }

  return null;
}
