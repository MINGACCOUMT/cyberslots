import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  antigravityFailureError,
  antigravityFailureLogMark,
  antigravityTerminalFailure,
  parseAntigravityFailureLog,
  parseAntigravityTerminalNotice,
  readAntigravityFailureLog,
} from './antigravityFailure';
import { AntigravityRecovery, type AntigravityRecoveryHost } from './antigravityRecovery';
import { parseAntigravityQuotaResetMs } from '../../providers/antigravity/antigravityQuota';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agy-failure-'));
  roots.push(root);
  return root;
}

describe('antigravityFailure · 通用终止与真实错误提取', () => {
  it('只把完整通用终止句判为失败，正文继续输出时不误判', () => {
    expect(antigravityTerminalFailure('\n⚠ Agent execution terminated due to error.\n')).toBe('⚠ Agent execution terminated due to error.');
    expect(antigravityTerminalFailure('分析如下：\n⚠ Agent execution terminated due to error.\n然后我继续执行。')).toBeUndefined();
    expect(antigravityTerminalFailure('Agent execution terminated due to error. 这只是引用。')).toBeUndefined();
  });

  it('识别 agy 1.5.9 末尾的 NOT_FOUND 终止状态，正文引用不误判', () => {
    const notice = '⚠ NOT_FOUND (code 404): Requested entity was not found.';
    expect(antigravityTerminalFailure(`已完成部分修改。\n${notice}\n`)).toBe(notice);
    expect(antigravityTerminalFailure(`${notice} 这只是引用。`)).toBeUndefined();
  });

  it('从真实 404 日志提取上游失败，不误判为额度耗尽', () => {
    const detail = parseAntigravityFailureLog(
      'E1116 12:45:31.293253 731 errorreport.go:307] agent executor error: generating and executing: NOT_FOUND (code 404): Requested entity was not found.',
    );
    expect(detail).toEqual({ kind: 'upstream', detail: 'NOT_FOUND (code 404): Requested entity was not found.' });
    expect(antigravityFailureError(detail)).toMatchObject({ code: 'antigravity-upstream-terminated' });
    expect(antigravityFailureError(detail).quotaExhausted).toBeUndefined();
  });

  it('通用 429 归 transient，官方 Individual quota 通知仍归硬额度', () => {
    const generic = parseAntigravityFailureLog(
      'E1123 13:50:02.211187 13043 errorreport.go:307] agent executor error: generating and executing: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).',
    );
    expect(generic).toMatchObject({ kind: 'transient' });
    expect(antigravityFailureError(generic)).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(antigravityFailureError(generic).quotaExhausted).toBeUndefined();

    const official = parseAntigravityTerminalNotice(
      '⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h7m24s.',
    );
    expect(official).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(official)).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });
  });

  it('从真实执行器 INTERNAL 日志提取上游失败', () => {
    expect(parseAntigravityFailureLog(
      'E1123 13:50:02.211187 13043 errorreport.go:307] agent executor error: generating and executing: INTERNAL (code 500): backend failure',
    )).toEqual({ kind: 'upstream', detail: 'INTERNAL (code 500): backend failure' });
  });

  it('从真实 400 日志提取地区限制，而不是只显示通用终止', () => {
    const log = 'E1110 16:24:53.739492 684 errorreport.go:273] agent executor error: generating and executing: FAILED_PRECONDITION (code 400): User location is not supported for the API use.';
    expect(parseAntigravityFailureLog(log)).toEqual({
      kind: 'location',
      detail: 'User location is not supported for the API use.',
    });
  });

  it('从本回合 errorreport 的 403 LOCATION_NOT_ELIGIBLE 提取地区码', () => {
    const log = 'E1110 16:25:17 errorreport.go:273] PERMISSION_DENIED LOCATION_NOT_ELIGIBLE\n"message": "Your location is not eligible for this service at this time. Detected location: CN."';
    expect(parseAntigravityFailureLog(log)).toMatchObject({ kind: 'location', location: 'CN', detail: 'PERMISSION_DENIED LOCATION_NOT_ELIGIBLE' });
  });

  it('后台 FetchConfig / ListExperiments 的地区 403 不冒充本回合真实错误', () => {
    const log = 'W1110 16:25:17 code_assist_client.go:429] AICode FetchConfig failed: "403 Forbidden" LOCATION_NOT_ELIGIBLE Detected location: CN';
    expect(parseAntigravityFailureLog(log)).toBeUndefined();
  });

  it.each([
    'E1123 13:50:02.211187 13043 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": net/http: TLS handshake timeout',
    'E1123 13:57:06.732176 19421 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:recordTrajectoryAnalytics": EOF',
    'E1123 13:58:06.732176 19421 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo": UNAVAILABLE',
    'E1123 13:59:06.732176 19421 errorreport.go:282] Failed to poll ListExperiments: UNAVAILABLE',
    'E1123 14:00:06.732176 19421 errorreport.go:100] minor internal error ignored',
  ])('后台辅助 RPC 与小写 internal 噪音不触发回合失败：%s', (line) => {
    expect(parseAntigravityFailureLog(line)).toBeUndefined();
  });

  it('地区限制错误条显示地区码与原始错误，并明确不应切换账号', () => {
    const error = antigravityFailureError({
      kind: 'location',
      location: 'CN',
      detail: 'User location is not supported for the API use.',
    });
    expect(error.code).toBe('antigravity-location-unsupported');
    expect(error.message).toContain('当前网络位置（CN）不受支持');
    expect(error.message).toContain('切换账号不会解决');
    expect(error.message).toContain('原始错误：User location is not supported for the API use.');
  });

  it('普通日志、启动期未登录警告和正文中的状态词不得冒充真实错误', () => {
    expect(parseAntigravityFailureLog('error getting token source: You are not logged into Antigravity.')).toBeUndefined();
    expect(parseAntigravityFailureLog('user transcript: FAILED_PRECONDITION (code 400): example only')).toBeUndefined();
    expect(parseAntigravityFailureLog('quota analysis in normal assistant output')).toBeUndefined();
  });

  it('只读取回合开始后新增的日志，不复用历史错误', () => {
    const root = tempRoot();
    const file = join(root, 'acp-server-20261110_000000-123.log');
    writeFileSync(file, 'E old errorreport.go: agent executor error: RESOURCE_EXHAUSTED history\n');
    const mark = antigravityFailureLogMark(root, 123);
    expect(mark).toBeDefined();
    writeFileSync(file, `${'E old errorreport.go: agent executor error: RESOURCE_EXHAUSTED history\n'}E now errorreport.go: agent executor error: generating and executing: FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n`);
    expect(readAntigravityFailureLog(mark!)).toMatchObject({ kind: 'location', detail: 'User location is not supported for the API use.' });
  });
});

describe('pollAntigravityFailureLog', () => {
  it('按 pid 增量追踪日志游标，同一条错误不重复上报，并切换读取新日志文件', async () => {
    const { mkdtempSync, appendFileSync, rmSync, utimesSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { pollAntigravityFailureLog } = await import('./antigravityFailure');

    const dir = mkdtempSync(join(tmpdir(), 'ag-failure-poll-'));
    try {
      expect(pollAntigravityFailureLog(undefined, dir, 4321)).toEqual({ mark: undefined, detail: undefined });

      const firstLog = join(dir, 'acp-server-first-4321.log');
      writeFileSync(firstLog, '');
      const t0 = pollAntigravityFailureLog(undefined, dir, 4321);
      expect(t0.mark).toEqual({ file: firstLog, offset: 0 });
      expect(t0.detail).toBeUndefined();

      appendFileSync(
        firstLog,
        'E1110 errorreport.go: agent executor error: generating and executing: FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n',
      );
      const t1 = pollAntigravityFailureLog(t0.mark, dir, 4321);
      expect(t1.detail).toMatchObject({ kind: 'location', detail: 'User location is not supported for the API use.' });
      expect((t1.mark?.offset ?? 0) > 0).toBe(true);

      // 游标已推进：未追加新内容时重复轮询不再重复报错
      const t2 = pollAntigravityFailureLog(t1.mark, dir, 4321);
      expect(t2.mark).toEqual(t1.mark);
      expect(t2.detail).toBeUndefined();

      // 同 pid 新日志文件出现且 mtime 更新：切到新文件从 0 读取
      const secondLog = join(dir, 'acp-server-second-4321.log');
      writeFileSync(
        secondLog,
        'E1110 errorreport.go: agent executor error: RESOURCE_EXHAUSTED (code 429): Quota exceeded for model\n',
      );
      const future = new Date(Date.now() + 10_000);
      utimesSync(secondLog, future, future);

      const t3 = pollAntigravityFailureLog(t2.mark, dir, 4321);
      expect(t3.mark?.file).toBe(secondLog);
      expect((t3.mark?.offset ?? 0) > 0).toBe(true);
      expect(t3.detail).toMatchObject({ kind: 'quota' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('从真实日志提取模型不可用 / Pro 掉级错误，映射到 antigravity-model-unavailable', () => {
    const detail = parseAntigravityFailureLog(
      'E1116 15:05:10.000000 101 errorreport.go:307] agent executor error: generating and executing: INVALID_ARGUMENT (code 400): selected model "gemini-4-hydrogen" is not among the models available to this account',
    );
    expect(detail).toMatchObject({ kind: 'model-unavailable' });
    expect(antigravityFailureError(detail)).toMatchObject({
      code: 'antigravity-model-unavailable',
      transient: false,
    });
  });

  it('识别末尾 ⚠ UNAUTHENTICATED (code 401) 终止提示行，并区分回合中 access token 过期与真正登录失效', () => {
    const notice =
      '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.';
    expect(antigravityTerminalFailure(`已完成检查。\n${notice}\n`)).toBe(notice);
    expect(antigravityTerminalFailure(`${notice} 正文引用而已`)).toBeUndefined();
    expect(antigravityTerminalFailure('⚠ Agent execution terminated due to error.')).toBe(
      '⚠ Agent execution terminated due to error.',
    );

    const logLine =
      'E1123 14:27:39.914543 1024078 errorreport.go:307] agent executor error: generating and executing: UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.';
    const expiredDetail = parseAntigravityFailureLog(logLine);
    expect(expiredDetail).toMatchObject({ kind: 'token-expired' });
    expect(antigravityFailureError(expiredDetail)).toMatchObject({
      code: 'antigravity-token-expired',
      transient: true,
    });
    expect(antigravityFailureError(expiredDetail).message).toContain('自动刷新并重试');

    const revokedLog = `${logLine}\nW1123 14:27:40.000000 1024078 browser.go:265] oauth2: "invalid_grant" Token has been expired or revoked.`;
    const revokedDetail = parseAntigravityFailureLog(revokedLog);
    expect(revokedDetail).toMatchObject({ kind: 'auth' });
    const revokedErr = antigravityFailureError(revokedDetail);
    expect(revokedErr.code).toBe('antigravity-auth-required');
    expect(revokedErr.transient).toBeUndefined();

    expect(parseAntigravityTerminalNotice(notice)).toMatchObject({ kind: 'token-expired' });
    expect(parseAntigravityTerminalNotice('⚠ Agent execution terminated due to error.')).toBeUndefined();
  });

  it('识别 agy 1.5.17 预付费余额不足为 quota，503 MODEL_CAPACITY_EXHAUSTED 为 transient', () => {
    const prepaid = parseAntigravityFailureLog(
      'E1125 10:00:00.000000 101 errorreport.go:307] agent executor error: generating and executing: FAILED_PRECONDITION (code 400): Your organization\'s prepaid balance is insufficient. Contact your administrator to add funds.',
    );
    expect(prepaid).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(prepaid)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });

    const capacity = parseAntigravityFailureLog(
      'E1125 10:01:00.000000 101 errorreport.go:307] agent executor error: generating and executing: UNAVAILABLE (code 503): MODEL_CAPACITY_EXHAUSTED',
    );
    expect(capacity).toMatchObject({ kind: 'transient' });
    expect(antigravityFailureError(capacity)).toMatchObject({
      code: 'antigravity-transient',
      transient: true,
    });
  });

  it('识别无 gRPC code 前缀的 agent executor error Quota reached 文案为 quota', async () => {
    const bareThirdPartyLog = parseAntigravityFailureLog(
      'E1126 17:17:30.000000 101 errorreport.go:307] agent executor error: Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.',
    );
    expect(bareThirdPartyLog).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(bareThirdPartyLog)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });

    const bareIndividualNotice = parseAntigravityTerminalNotice(
      '⚠ failed to construct executor: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h10m.',
    );
    expect(bareIndividualNotice).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(bareIndividualNotice)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });

    const bareRollingThirdPartyLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h7m25s.',
    );
    expect(bareRollingThirdPartyLog).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(bareRollingThirdPartyLog)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });

    const bareRollingUsageNotice = parseAntigravityTerminalNotice(
      '⚠ failed to construct executor: 5-hour usage limit reached. Wait for your limit to reset. Resets in 2h10m.',
    );
    expect(bareRollingUsageNotice).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(bareRollingUsageNotice)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });

    const bareUsageLimitLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: Usage limit reached. Wait for your limit to reset. Resets in 30m.',
    );
    expect(bareUsageLimitLog).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(bareUsageLimitLog)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });

    const thirdPartyApiUsageLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: GitHub API usage limit reached. Wait for your limit to reset. Resets in 1h.',
    );
    expect(thirdPartyApiUsageLog).toMatchObject({ kind: 'upstream' });

    const colonThirdPartyApiLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: GitHub API: usage limit reached. Wait for your limit to reset. Resets in 30m.',
    );
    expect(colonThirdPartyApiLog).toMatchObject({ kind: 'upstream' });

    const workflowColonQuotaLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: WorkflowError: quota limit reached. Wait for your limit to reset. Resets in 30m.',
    );
    expect(workflowColonQuotaLog).toMatchObject({ kind: 'upstream' });

    const compoundGenericWithBareUsageLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota). Usage limit reached. Wait for your limit to reset. Resets in 30m.',
    );
    expect(compoundGenericWithBareUsageLog).toMatchObject({ kind: 'quota' });
    expect(antigravityFailureError(compoundGenericWithBareUsageLog)).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });

    const http429TransportUsageLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: transport error (HTTP 429): Usage limit reached. Wait for your limit to reset. Resets in 30m.',
    );
    expect(http429TransportUsageLog).toMatchObject({ kind: 'quota' });
    const http429TransportErr = antigravityFailureError(http429TransportUsageLog);
    expect(http429TransportErr).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });
    expect(parseAntigravityQuotaResetMs(http429TransportErr.message)).toBe(30 * 60 * 1000);

    const nestedExecutorUsageLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: failed to construct executor: generating and executing: Usage limit reached. Wait for your limit to reset. Resets in 30m.',
    );
    expect(nestedExecutorUsageLog).toMatchObject({ kind: 'quota' });
    expect(parseAntigravityQuotaResetMs(antigravityFailureError(nestedExecutorUsageLog).message)).toBe(30 * 60 * 1000);

    const thirdPartyTransportLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: transport error (GitHub API): usage limit reached. Wait for your limit to reset. Resets in 30m.',
    );
    expect(thirdPartyTransportLog).toMatchObject({ kind: 'upstream' });

    const bare5hQuotaLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: 5-hour quota reached. Resets in 4h.',
    );
    expect(bare5hQuotaLog).toMatchObject({ kind: 'quota' });
    expect(parseAntigravityQuotaResetMs(antigravityFailureError(bare5hQuotaLog).message)).toBe(4 * 3600 * 1000);

    // 超长执行器包装头超过 300 字时仍应保留尾部的 Resets in resetMs
    const longWrappedQuotaLog = parseAntigravityFailureLog(
      `E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: failed to construct executor: generating and executing: ${'x '.repeat(130)}5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h7m25s.`,
    );
    expect(longWrappedQuotaLog).toBeDefined();

    const longExecutorPrefixRealNotice = parseAntigravityFailureLog(
      `E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: failed to construct executor: generating and executing: 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h7m25s. ${'detail '.repeat(30)}`,
    );
    expect(longExecutorPrefixRealNotice).toMatchObject({ kind: 'quota' });

    const longDetailKeepingResetMs = parseAntigravityFailureLog(
      `E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: failed to construct executor: generating and executing: transport error (HTTP 429): Usage limit reached. Wait for your limit to reset. Resets in 4h7m25s.`,
    );
    expect(longDetailKeepingResetMs).toMatchObject({ kind: 'quota' });
    expect(parseAntigravityQuotaResetMs(antigravityFailureError(longDetailKeepingResetMs).message)).toBe((4 * 3600 + 7 * 60 + 25) * 1000);

    // 大量换行空白与带触发行尾随空格的畸形输入对 antigravityTerminalFailure 不应退化为 O(N^2)。
    // 实测依据：线性实现隔离运行 <15ms，满载/无插桩 CI <150ms，旧 O(N²) 回溯正则实测退化 >4,000ms；
    // coverage v8 插桩通过 CS_SKIP_PERF_TESTS=1 跳过墙钟断言，无插桩取 2000ms 宽阈防共享 runner 假红。
    const termStartMs = performance.now();
    expect(antigravityTerminalFailure(`${'\n '.repeat(64_000)}x`)).toBeUndefined();
    expect(antigravityTerminalFailure(`⚠ agent executor error: ${' '.repeat(64_000)}\n${' '.repeat(64_000)}x`)).toBeUndefined();
    expect(antigravityTerminalFailure(`⚠ agent executor error: foo${' '.repeat(64_000)}\nx`)).toBeUndefined();
    expect(antigravityTerminalFailure(`⚠ failed to construct executor: ${' '.repeat(64_000)}\nx`)).toBeUndefined();
    expect(antigravityTerminalFailure(`⚠ agent executor error: ${' '.repeat(64_000)}\u3000`)).toBeUndefined();
    expect(antigravityTerminalFailure(`⚠ failed to construct executor: ${' '.repeat(64_000)}\u00A0`)).toBeUndefined();
    expect(antigravityTerminalFailure(`⚠ agent executor error: ${' '.repeat(64_000)}\rx`)).toBeUndefined();
    expect(antigravityTerminalFailure('⚠ agent executor error:   \n')).toBeUndefined();
    if (process.env.CS_SKIP_PERF_TESTS !== '1') {
      expect(performance.now() - termStartMs).toBeLessThan(2_000);
    }

    // 第三方包装/上下文与未授权 429/ResourceExhausted 服务名绝不误升级为 quota 或触发 AntigravityRecovery.findFailover
    const bogusQuotaLines = [
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: GitHub API: 5-hour quota reached. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: GitHub API: agent executor error: 5-hour quota reached. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: GitHub API: generating and executing: Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: GitHub API: RESOURCE_EXHAUSTED (code 429): 5-hour quota reached. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: WorkflowError: daily quota reached. Resets in 1h.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: GitHub API: 5-hour quota reachedness.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: INTERNAL (code 500): GitHub API: 5-hour quota reached. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: transport error (GitHub API 429): Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: transport error (429 GitHub API): Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: transport error (HTTP 429 GitHub API): Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: transport error (ResourceExhausted GitHub API): Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: transport error (ResourceExhausted: GitHub API): Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: transport error (ResourceExhausted - upstream): 5-hour quota reached. Resets in 30m.',
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429 GitHub API): Usage limit reached. Wait for your limit to reset. Resets in 30m.',
    ];
    for (const line of bogusQuotaLines) {
      const parsed = parseAntigravityFailureLog(line);
      expect(parsed).toMatchObject({ kind: 'upstream' });
      const err = antigravityFailureError(parsed);
      expect(err.code).toBe('antigravity-upstream-terminated');
      expect(err.quotaExhausted).toBeUndefined();
      expect(parseAntigravityQuotaResetMs(err.message)).toBeUndefined();
    }

    // 第三方前缀直接出现在 gRPC 或未锚定 executor 前部时（无外层 agent executor error 包裹），通知与 glog 均须直接拒认（绝不截取后半段升级为 quota）
    const midLineThirdPartyPrefixes = [
      'GitHub API: RESOURCE_EXHAUSTED (code 429): 5-hour quota reached. Resets in 30m.',
      'GitHub API: agent executor error: 5-hour quota reached. Resets in 30m.',
      'GitHub API: agent executor error: RESOURCE_EXHAUSTED (code 429): 5-hour quota reached. Resets in 30m.',
      'GitHub API: failed to construct executor: Usage limit reached. Wait for your limit to reset. Resets in 30m.',
    ];
    for (const raw of midLineThirdPartyPrefixes) {
      expect(parseAntigravityTerminalNotice(raw)).toBeUndefined();
      expect(parseAntigravityFailureLog(`E1215 12:11:43.621451 794 errorreport.go:287] ${raw}`)).toBeUndefined();
    }

    // 包装后的 HTTP 429 通用资源耗尽与主回合口径统一为 transient
    const http429GenericLog = parseAntigravityFailureLog(
      'E1215 12:11:43.621451 794 errorreport.go:287] agent executor error: generating and executing: transport error (HTTP 429): Resource has been exhausted (e.g. check quota).',
    );
    expect(http429GenericLog).toMatchObject({ kind: 'transient' });
    expect(antigravityFailureError(http429GenericLog)).toMatchObject({
      code: 'antigravity-transient',
      transient: true,
    });
    expect(antigravityFailureError(http429GenericLog).quotaExhausted).toBeUndefined();

    const resourceExhaustedHttp429GenericLog = parseAntigravityFailureLog(
      'E1216 16:51:10.915640 17182 errorreport.go:287] generating and executing: transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).',
    );
    expect(resourceExhaustedHttp429GenericLog).toMatchObject({ kind: 'transient' });
    expect(antigravityFailureError(resourceExhaustedHttp429GenericLog)).toMatchObject({
      code: 'antigravity-transient',
      transient: true,
    });
    expect(antigravityFailureError(resourceExhaustedHttp429GenericLog).quotaExhausted).toBeUndefined();

    // 真实 agy 日志格式：transport error (ResourceExhausted, HTTP 429) + 重复串联 `: RESOURCE_EXHAUSTED (code 429): ...`
    const realResourceExhaustedHttp429Log = parseAntigravityFailureLog(
      'E1216 16:51:10.915640   17182 errorreport.go:287] generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 90h54m32s.: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 90h54m32s.',
    );
    expect(realResourceExhaustedHttp429Log).toMatchObject({ kind: 'quota' });
    const realResourceExhaustedHttp429Err = antigravityFailureError(realResourceExhaustedHttp429Log);
    expect(realResourceExhaustedHttp429Err).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });
    const expected90hResetMs = (90 * 3600 + 54 * 60 + 32) * 1000;
    expect(parseAntigravityQuotaResetMs(realResourceExhaustedHttp429Err.message)).toBe(expected90hResetMs);

    // 下游 AntigravityRecovery 接缝断言：第三方错误绝不触发 findFailover；真实 HTTP 429 官方通知准确传出 quotaResetMs
    const findFailover = vi.fn(async () => ({ kind: 'unconfirmed' as const }));
    const host: AntigravityRecoveryHost = {
      session: vi.fn(() => ({ slot: 1 as const, modelId: 'claude-opus-5-5' })),
      autoSwitchEnabled: vi.fn(() => true),
      findFailover,
      cancelProbe: vi.fn(async () => undefined),
      markRestricted: vi.fn(),
      handover: vi.fn(async () => undefined),
      announce: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      resumeGoal: vi.fn(async () => undefined),
    };
    const recovery = new AntigravityRecovery(host);
    for (const [idx, line] of bogusQuotaLines.entries()) {
      const err = antigravityFailureError(parseAntigravityFailureLog(line));
      recovery.notePrompt(`s-bogus-${idx}`, { text: 'task' });
      recovery.observe(`s-bogus-${idx}`, { type: 'turn.started', turnId: 1 });
      recovery.observe(`s-bogus-${idx}`, { type: 'error', turnId: 1, source: 'provider', ...err });
      recovery.observe(`s-bogus-${idx}`, { type: 'turn.ended', turnId: 1, stopReason: 'error' });
      await recovery.pending(`s-bogus-${idx}`);
    }
    expect(findFailover).not.toHaveBeenCalled();

    recovery.notePrompt('s-real-http429', { text: 'task' });
    recovery.observe('s-real-http429', { type: 'turn.started', turnId: 1 });
    recovery.observe('s-real-http429', { type: 'error', turnId: 1, source: 'provider', ...http429TransportErr });
    recovery.observe('s-real-http429', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'error',
      quotaExhausted: true,
      resolvedModel: 'claude-opus-5-5',
    });
    await recovery.pending('s-real-http429');
    expect(findFailover).toHaveBeenCalledTimes(1);
    expect(findFailover).toHaveBeenCalledWith(1, 'claude-opus-5-5', {
      sessionId: 's-real-http429',
      quotaResetMs: 30 * 60 * 1000,
    });

    recovery.notePrompt('s-real-resource-exhausted-http429', { text: 'task' });
    recovery.observe('s-real-resource-exhausted-http429', { type: 'turn.started', turnId: 1 });
    recovery.observe('s-real-resource-exhausted-http429', {
      type: 'error',
      turnId: 1,
      source: 'provider',
      ...realResourceExhaustedHttp429Err,
    });
    recovery.observe('s-real-resource-exhausted-http429', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'error',
      quotaExhausted: true,
      resolvedModel: 'gemini-4-hydrogen',
    });
    await recovery.pending('s-real-resource-exhausted-http429');
    expect(findFailover).toHaveBeenCalledTimes(2);
    expect(findFailover).toHaveBeenLastCalledWith(1, 'gemini-4-hydrogen', {
      sessionId: 's-real-resource-exhausted-http429',
      quotaResetMs: expected90hResetMs,
    });
  });
});

