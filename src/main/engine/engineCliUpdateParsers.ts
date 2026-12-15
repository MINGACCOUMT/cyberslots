/**
 * engineCliUpdateParsers — 一键升级的纯文本解析叶子。
 *
 * 从 `engineCliUpdate.ts` 抽出（该文件受 400 分支预算约束）：这里全是
 * 「把 CLI 输出读成事实」的无副作用函数，可在不 spawn、不读盘的前提下单测。
 * 编排层只负责调用，不复制判据。
 */
import type { EngineId } from '@shared/types';
import { L } from '../i18n';
import type { NpmLogDiag } from './cliUpdateState';

/** 自带更新器的检查结果（只用于原生/PATH 形态）。 */
export interface SelfCheckResult {
  /** 更新器报告的当前版本（可选，用于补齐快照缺失）。 */
  current?: string;
  /** 更新器报告的目标版本（可选；没有 check 能力时为空）。 */
  latest?: string;
  /** true = 明确有新版；false = 明确已最新；undefined = 输出不可解析。 */
  hasUpdate?: boolean;
}

/**
 * 解析 `omp update --check` 的输出（纯函数，导出供单测直接钉）。
 *
 * 真机实测（2026-10-19，omp/18.8.7）：
 *   Current version: 18.8.7
 *   New version available: 18.12.2
 * 已最新时输出 `Already up to date.`（无目标版本行）。输出可能带 ANSI 颜色，
 * 先剥掉再匹配；认不出返回 undefined（编排层按「可委托更新」处理，不编造目标）。
 */
export function parseOmpUpdateCheck(out: string): SelfCheckResult | undefined {
  const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
  const stripV = (v: string | undefined): string | undefined => v?.replace(/^v/i, '');
  // 只取 semver 形状，避免把 `18.12.2.` 这类尾标点带进 compareVersions。
  const VERSION = String.raw`v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?`;
  const current = stripV(new RegExp(`Current version:\\s*(${VERSION})`, 'i').exec(clean)?.[1]);
  const latest = stripV(new RegExp(`New version available:\\s*(${VERSION})`, 'i').exec(clean)?.[1]);
  if (latest) return { current, latest, hasUpdate: true };
  // 只认完整的「已最新」行；`Not up to date` 这类否定句不能误判成已最新。
  // 允许行首状态符号（真机输出是 `✔ Already up to date`）。
  if (/^\s*[^\p{L}\p{N}]*\s*(?:already\s+up to date|(?:omp\s+)?is\s+up to date|up to date)\.?\s*$/imu.test(clean)) {
    return { current, latest: current, hasUpdate: false };
  }
  return current ? { current } : undefined;
}

/**
 * 把 npm 的 `ETARGET` 失败读成「镜像滞后」这一具体事实（读不出返回 undefined）。
 *
 * 只在自定义 registry 下给出提示：官方源报 ETARGET 就是版本真的不存在，
 * 编造「镜像没同步」会误导用户。
 */
export function explainNpmFailure(args: {
  stderr: string;
  registry: string;
  packageName?: string;
  target?: string;
  prefix?: string;
  allowScripts?: string;
}): string | undefined {
  const { stderr, registry, packageName, target, prefix, allowScripts } = args;
  if (!packageName) return undefined;
  if (registry.replace(/\/+$/, '') === 'https://registry.npmjs.org') return undefined;
  const missing = /notarget No matching version found for\s+((?:@[^\s@]+\/)?[^\s@]+)@([^\s]+)/.exec(stderr);
  if (!missing) return undefined;
  const missingName = missing[1] ?? '';
  const missingVersion = (missing[2] ?? '').replace(/[.,;:]+$/, '');
  if (!missingName || !missingVersion) return undefined;
  if (missingName === packageName) return undefined;
  const command =
    `npm_config_registry=https://registry.npmjs.org npm i -g --prefix "${prefix ?? '<npm 全局根>'}"` +
    `${allowScripts ? ` --allow-scripts=${allowScripts}` : ''} ${packageName}@${target ?? 'latest'}`;
  return L(
    `你的 npm 源（${registry}）还没同步 ${missingName}@${missingVersion}：上游已发版、镜像滞后，不是版本不存在。等镜像同步后重试；或本次临时改走官方源（postinstall 里的嵌套 npm 会继承这个环境变量）：\n${command}`,
    `Your npm registry (${registry}) has not synced ${missingName}@${missingVersion} yet — upstream is ahead of the mirror; the version does exist. Retry once the mirror catches up, or install from the official registry for this run (the nested npm in postinstall inherits the env var):\n${command}`,
  );
}

/** 抽取 npm 日志探测的扁平摘要字段，供超时/回滚日志复用。 */
export function npmLogDiagForLog(diag?: NpmLogDiag): Record<string, unknown> {
  if (!diag) return {};
  return {
    npmLogStatus: diag.status,
    npmCacheDir: diag.cacheDir,
    npmLogsDir: diag.logsDir,
    ...(diag.logPath ? { npmLogPath: diag.logPath, npmLogBytes: diag.lastBytes } : {}),
    ...(diag.errorCode ? { npmLogErrorCode: diag.errorCode } : {}),
  };
}

/** 根据真实日志探测结果生成 npm 安装/回退超时文案（避免找不到日志目录或日志文件时笼统归因镜像）。 */
export function formatNpmTimeoutMessage(args: {
  action: 'upgrade' | 'rollback';
  stalled: boolean;
  stalledMinutes: number;
  timeoutMinutes: number;
  logDiag?: NpmLogDiag;
}): string {
  const { action, stalled, stalledMinutes, timeoutMinutes, logDiag } = args;
  const zhOp = action === 'rollback' ? 'npm 回退安装' : 'npm 安装';
  const enOp = action === 'rollback' ? 'npm rollback install' : 'npm install';
  if (!stalled) {
    return L(`${zhOp}超时（${timeoutMinutes} 分钟）`, `${enOp} timed out (${timeoutMinutes} minutes)`);
  }
  if (logDiag?.status === 'logs-dir-missing' || logDiag?.status === 'logs-dir-unreadable') {
    return L(
      `${zhOp} ${stalledMinutes} 分钟无任何输出，且无法访问 npm 日志目录（${logDiag.logsDir}），无法观测安装进展，已中止。请检查 npm cache 配置或目录权限后重试。`,
      `${enOp} produced no output for ${stalledMinutes} minutes and the npm logs directory (${logDiag.logsDir}) could not be accessed, so progress could not be observed; aborted. Check your npm cache configuration or directory permissions and retry.`,
    );
  }
  if (logDiag?.status === 'no-debug-log') {
    return L(
      `${zhOp} ${stalledMinutes} 分钟无任何输出，且日志目录（${logDiag.logsDir}）中未生成本次安装的 debug 日志，无法观测下载进展，已中止。请检查 npm 日志配置、网络或更新源后重试。`,
      `${enOp} produced no output for ${stalledMinutes} minutes and no debug log for this run was found in ${logDiag.logsDir}, so progress could not be observed; aborted. Check your npm logging settings, network, or update registry and retry.`,
    );
  }
  return L(
    `${zhOp} ${stalledMinutes} 分钟无任何进展（无输出、npm 日志无新增），已中止。可能是当前网络或更新源无响应，请检查网络或更换更新源后重试。`,
    `${enOp} made no progress for ${stalledMinutes} minutes (no output, no npm log growth); aborted. The network or update registry may be unresponsive — check your connection or try another update registry.`,
  );
}

const CONNECT_TIMEOUT_RE =
  /\b(?:ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ConnectTimeoutError)\b/i;

/** 抽取完整异常文本（含 cause / AggregateError 子错误与错误码），用于日志留痕与分类。 */
export function rawErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const parts: string[] = [];
  const pushMeta = (e: unknown): void => {
    if (!e || typeof e !== 'object') return;
    const msg = e instanceof Error ? e.message.trim() : '';
    const code = (e as { code?: unknown }).code;
    if (msg && !parts.some((p) => p.includes(msg))) parts.push(msg);
    if (typeof code === 'string' && code.trim() && !parts.some((p) => p.includes(code))) parts.push(code.trim());
  };
  pushMeta(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  pushMeta(cause);
  if (cause && typeof cause === 'object' && Array.isArray((cause as { errors?: unknown[] }).errors)) {
    for (const sub of (cause as { errors: unknown[] }).errors.slice(0, 3)) pushMeta(sub);
  }
  return parts.join(': ') || err.name || 'Error';
}

export function isConnectionTimeoutError(err: unknown): boolean {
  return CONNECT_TIMEOUT_RE.test(rawErrorDetail(err));
}

/** 把可续传直连的底层异常（含 Chromium `net::ERR_*`）翻译为用户可理解的中文/英文提示。 */
export function explainDirectDownloadError(engine: EngineId, raw: string, partialBytes: number): string {
  const resumeZh = partialBytes > 0 ? '（已下载部分已保留，可稍后继续）' : '';
  const resumeEn = partialBytes > 0 ? ' (downloaded bytes are kept for resume)' : '';

  if (/failed to back up/.test(raw)) {
    return L(
      '无法备份旧版本文件（被占用 / 空间不足 / 无权限）。已下载的升级包已保留，处理后重试即可继续。',
      'Could not back up the previous binary (in use / out of space / permission denied). The downloaded update is kept; retry after fixing it.',
    );
  }
  if (/EBUSY|EPERM|被占用/.test(raw)) {
    return L(
      `目标文件被占用，无法替换（可能还有其它 ${engine} 进程在运行）。请关闭后重试。`,
      `The target file is in use and cannot be replaced (another ${engine} process may be running). Close it and retry.`,
    );
  }
  if (/EACCES/.test(raw)) {
    return L(
      '没有写入目标目录的权限，无法替换。请检查安装目录权限后重试（已下载部分会保留）。',
      'No permission to write to the target directory. Check the install directory permissions and retry (downloaded bytes are kept).',
    );
  }
  if (/ENOSPC|no space left/i.test(raw)) {
    return L(
      '磁盘空间不足，无法写入升级包。清理空间后重试（已下载部分会保留）。',
      'Not enough disk space to write the update. Free some space and retry (downloaded bytes are kept).',
    );
  }
  if (/installed binary failed verification/.test(raw)) {
    return L(
      '新版本替换后启动自检未通过，已自动回滚到旧版本。已保留下载包，可稍后重试。',
      'The newly installed binary failed post-install verification and was rolled back to the previous version. The downloaded package was kept for retry.',
    );
  }
  if (/digest mismatch|size mismatch|exceeds the expected size/i.test(raw)) {
    return L(
      '下载的升级包校验未通过（文件不完整或与校验值不符），请重试升级。',
      'Downloaded package verification failed (incomplete or corrupted); please retry the upgrade.',
    );
  }
  if (/download stalled/i.test(raw)) {
    return L(
      `下载升级包长时间未收到数据，已中止${resumeZh}。请检查网络连接或代理/VPN 设置后重试。`,
      `Download stalled with no data received${resumeEn}. Check your network or proxy/VPN settings and retry.`,
    );
  }
  if (CONNECT_TIMEOUT_RE.test(raw)) {
    return L(
      `连接下载服务器超时，无法下载升级包${resumeZh}。请检查网络连接或代理/VPN 设置后重试。`,
      `Timed out connecting to the download server${resumeEn}. Check your network or proxy/VPN settings and retry.`,
    );
  }
  if (/\b(?:ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED|ERR_PROXY_AUTH_REQUESTED)\b/i.test(raw)) {
    return L(
      `通过代理连接下载服务器失败${resumeZh}。请检查系统代理或 VPN 设置后重试。`,
      `Failed to connect to the download server via proxy${resumeEn}. Check your system proxy or VPN settings and retry.`,
    );
  }
  if (/\b(?:ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE)\b/i.test(raw)) {
    return L(
      `无法访问下载服务器（网络未连接或 DNS 解析失败）${resumeZh}。请检查网络连接后重试。`,
      `Could not reach the download server (offline or DNS lookup failed)${resumeEn}. Check your network connection and retry.`,
    );
  }
  if (/\b(?:ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_ABORTED|ERR_SSL_|ERR_CERT_|ECONNRESET|ECONNREFUSED|fetch failed)\b/i.test(raw)) {
    return L(
      `下载连接中断或被拒绝${resumeZh}。请检查网络连接或代理/VPN 设置后重试。`,
      `The download connection was interrupted or refused${resumeEn}. Check your network or proxy/VPN settings and retry.`,
    );
  }
  const http = /download failed: HTTP (\d+)/i.exec(raw);
  if (http?.[1]) {
    return L(
      `下载服务器返回错误（HTTP ${http[1]}）${resumeZh}。请稍后重试。`,
      `The download server returned HTTP ${http[1]}${resumeEn}. Please try again later.`,
    );
  }
  if (/net::ERR_[A-Z0-9_]+/i.test(raw)) {
    return L(
      `网络请求失败，无法完成升级包下载${resumeZh}。请检查网络连接或代理设置后重试。`,
      `Network error while downloading the update${resumeEn}. Check your network or proxy settings and retry.`,
    );
  }
  return raw;
}
