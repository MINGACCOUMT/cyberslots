import { describe, expect, it } from 'vitest';

import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from '../../providers/antigravity/antigravityQuota';
import {
  antigravityQuotaExhaustedError,
  classifyAntigravityTurnError,
  isAntigravityModelUnavailableDetail,
  isAntigravityModelUnavailableError,
} from './antigravityTurnError';

/**
 * 归类顺序即优先级：认证 → 账号受限 → 配额 → 限流 → 进程退出 → 网络/兜底。
 * 同一条文本可能同时命中多条正则，所以每例都断言 `code`（而不是只断言 message）。
 */
describe('classifyAntigravityTurnError', () => {
  it('认证失效优先：message 精确等于 authentication required', () => {
    const result = classifyAntigravityTurnError('Authentication required', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-auth-required');
    expect(result.transient).toBeUndefined();
    expect(result.quotaExhausted).toBeUndefined();
  });

  it('账号受限：不可瞬时重试（transient=false）', () => {
    const detail = 'account suspended: ToS violation';
    const result = classifyAntigravityTurnError(detail, DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-account-restricted');
    expect(result.transient).toBe(false);
    expect(result.message).toContain(detail);
  });

  it('配额耗尽：quotaExhausted=true（供切号/熔断链路识别）', () => {
    const result = classifyAntigravityTurnError('RESOURCE_EXHAUSTED: quota exceeded for model', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-quota-exhausted');
    expect(result.quotaExhausted).toBe(true);
    expect(result.transient).toBeUndefined();
  });

  it('通用 RESOURCE_EXHAUSTED 429 不冒充套餐额度耗尽，官方硬额度通知仍归 quota', () => {
    const generic = classifyAntigravityTurnError(
      'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(generic).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(generic.quotaExhausted).toBeUndefined();

    const official = classifyAntigravityTurnError(
      'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h7m24s.',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(official).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });

    const thirdParty = classifyAntigravityTurnError(
      'RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(thirdParty).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });

    const compoundBareUsageLimit = classifyAntigravityTurnError(
      'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota). Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(compoundBareUsageLimit).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });

    const compoundThirdPartyApiLimit = classifyAntigravityTurnError(
      'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota). GitHub API: usage limit reached. Wait for your limit to reset. Resets in 30m.',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(compoundThirdPartyApiLimit).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(compoundThirdPartyApiLimit.quotaExhausted).toBeUndefined();

    const compoundThirdParty5h = classifyAntigravityTurnError(
      'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota). GitHub API: 5-hour quota reached. Resets in 30m.',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(compoundThirdParty5h).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(compoundThirdParty5h.quotaExhausted).toBeUndefined();

    const wrappedHttp429Generic = classifyAntigravityTurnError(
      'transport error (HTTP 429): Resource has been exhausted (e.g. check quota).',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(wrappedHttp429Generic).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(wrappedHttp429Generic.quotaExhausted).toBeUndefined();

    const thirdPartyPrefixed429 = classifyAntigravityTurnError(
      'GitHub API: RESOURCE_EXHAUSTED (code 429): 5-hour quota reached. Resets in 30m.',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(thirdPartyPrefixed429).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(thirdPartyPrefixed429.quotaExhausted).toBeUndefined();

    for (const thirdPartyDetail of [
      'GitHub API: usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'WorkflowError: quota limit reached. Wait for your limit to reset. Resets in 30m.',
      'GitHub API: 5-hour quota reached. Resets in 30m.',
      'WorkflowError: daily quota reached. Resets in 1h.',
      'GitHub API: 5-hour quota reachedness.',
      'agent executor error: GitHub API: agent executor error: 5-hour quota reached. Resets in 30m.',
      'agent executor error: GitHub API: generating and executing: Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'transport error (ResourceExhausted GitHub API): Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'transport error (ResourceExhausted: GitHub API): Usage limit reached. Wait for your limit to reset. Resets in 30m.',
      'Here is a GitHub API error:\n5-hour quota reached. Resets in 30m.\nContinuing my analysis.',
      'GitHub API returned:\nUsage limit reached. Wait for your limit to reset. Resets in 30m.',
      'disk quota exceeded on /tmp',
    ]) {
      const nonQuota = classifyAntigravityTurnError(thirdPartyDetail, DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
      expect(nonQuota.code).toBe('antigravity-turn-failed');
      expect(nonQuota.quotaExhausted).toBeUndefined();
    }

    expect(antigravityQuotaExhaustedError('CUSTOM_QUOTA')).toMatchObject({
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    });
  });

  it('限流 429 归 transient', () => {
    const result = classifyAntigravityTurnError('rate limit hit (429)', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-transient');
    expect(result.transient).toBe(true);
  });

  it('ACP 进程退出单独归类（进程退出 → 可重开续接）', () => {
    const result = classifyAntigravityTurnError('ACP connection closed unexpectedly', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-process-exited');
    expect(result.transient).toBe(true);
  });

  it('网络/过载归 transient', () => {
    const result = classifyAntigravityTurnError('503 service unavailable: ECONNRESET', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-transient');
    expect(result.transient).toBe(true);
  });

  it('未知错误兜底：带原文、不给 transient（不误触发重试）', () => {
    const detail = 'some brand new failure';
    const result = classifyAntigravityTurnError(detail, DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
    expect(result.code).toBe('antigravity-turn-failed');
    expect(result.transient).toBeUndefined();
    expect(result.quotaExhausted).toBeUndefined();
    expect(result.message).toContain(detail);
  });

  it('Pro 掉级 / 模型不在当前账号可用列表 / 思考深度失配回落均归入 antigravity-model-unavailable', () => {
    const samples = [
      'selected model "gemini-4-hydrogen" is not among the models available to this account',
      'Thinking level "xhigh" is not offered for model "Gemini 3.8 Flash"',
      'model "gemini-4-hydrogen" is not in the user\'s model dropdown: missing tier',
      'failed to resolve model "gemini-4-hydrogen": model not found',
      'selected model failed: this model requires Pro subscription upgrade',
      'Thinking level xhigh is not available without an active model',
    ];
    for (const detail of samples) {
      const result = classifyAntigravityTurnError(detail, DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER);
      expect(result.code).toBe('antigravity-model-unavailable');
      expect(result.transient).toBe(false);
      expect(result.modelUnavailable).toBe(true);
      expect(isAntigravityModelUnavailableError(new Error(detail))).toBe(true);
    }
    // auth / restricted / quota 优先级仍高于 model-unavailable
    expect(classifyAntigravityTurnError('RESOURCE_EXHAUSTED: selected model is not among the models available', DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER).code).toBe('antigravity-quota-exhausted');
    // 不得跨行拼接误判
    expect(isAntigravityModelUnavailableDetail('selected model "foo"\nis not among the models available')).toBe(false);
    expect(isAntigravityModelUnavailableDetail('model "foo"\nrequires pro subscription')).toBe(false);

    // O(N^3)/O(N^2) 回溯防护：重复关键词长单行必须线性返回。
    // 实测依据（本机 Node 24）：线性实现隔离运行 <20ms（单跑 ~7ms），8 核满载/无插桩 CI <150ms；
    // 修复前旧正则（3c109d67~1）在当前规模下实测退化：selected model×24k 单正则 ≈10,580ms（全模式组 ≈41,483ms）、
    // model×42k 全模式组 ≈24,364ms、model requires×2k O(N³) >15,000ms。
    // coverage v8 插桩通过 CS_SKIP_PERF_TESTS=1 跳过墙钟断言，无插桩取 2000ms 宽阈（仍稳定拦截 >10s 退化）。
    const redosStartMs = performance.now();
    expect(isAntigravityModelUnavailableDetail('model requires '.repeat(2_000))).toBe(false);
    expect(isAntigravityModelUnavailableDetail('selected model '.repeat(24_000))).toBe(false);
    expect(isAntigravityModelUnavailableDetail('model '.repeat(42_000))).toBe(false);
    if (process.env.CS_SKIP_PERF_TESTS !== '1') {
      expect(performance.now() - redosStartMs).toBeLessThan(2_000);
    }
  });

  it('agy 1.5.17 预付费余额不足归 quota，MODEL_CAPACITY_EXHAUSTED 归 transient', () => {
    const prepaid = classifyAntigravityTurnError(
      "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(prepaid).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });

    const cap = classifyAntigravityTurnError(
      'UNAVAILABLE: MODEL_CAPACITY_EXHAUSTED',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(cap).toMatchObject({ code: 'antigravity-transient', transient: true });

    const prepaidAlt = classifyAntigravityTurnError(
      'insufficient remaining prepaid balance on organization account',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(prepaidAlt).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });

    // O(N^2) 回溯防护：重复 insufficient 或换行隔离不退化且不跨行拼接。
    // 实测依据（本机 Node 24）：线性实现隔离运行 <20ms，满载/无插桩 CI <150ms；
    // 修复前旧 O(N²) 正则（3c109d67~1）在 insufficient×25k 上实测退化 ≈12,886ms。
    // coverage v8 插桩跳过墙钟断言，无插桩取 2000ms 宽阈（仍稳定拦截 >12s 退化）。
    const prepaidStartMs = performance.now();
    expect(classifyAntigravityTurnError('insufficient '.repeat(25_000), DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER).code).toBe('antigravity-turn-failed');
    expect(classifyAntigravityTurnError(`${'insufficient '.repeat(5_000)}prepaid\nbalance`, DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER).code).toBe('antigravity-turn-failed');
    if (process.env.CS_SKIP_PERF_TESTS !== '1') {
      expect(performance.now() - prepaidStartMs).toBeLessThan(2_000);
    }
  });

  it('transport error (ResourceExhausted, HTTP 429) 精确区分官方硬配额与通用 429', () => {
    const hardQuota = classifyAntigravityTurnError(
      'generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 90h54m32s.: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 90h54m32s.',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(hardQuota).toMatchObject({ code: 'antigravity-quota-exhausted', quotaExhausted: true });

    const generic429 = classifyAntigravityTurnError(
      'generating and executing: transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).',
      DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    );
    expect(generic429).toMatchObject({ code: 'antigravity-transient', transient: true });
    expect(generic429.quotaExhausted).toBeUndefined();
  });
});
