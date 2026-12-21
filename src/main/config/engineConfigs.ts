/**
 * engineConfigs — read-only view of the user's own CLI configs
 * (~/.kimi-code/config.toml, ~/.codex/config.toml)。本程序永不写这两个
 * 文件，只读快照供设置页展示与模型候选解析。
 */

import { parse as tomlParse } from 'smol-toml';
import { spawnSync } from 'node:child_process';

import { spawnProbe } from '../engine/spawnProbe';
import { binaryStatFingerprint, parseCliSemverToken } from '../engine/cliVersionProbe';
import { kimiEffortDomain } from '@shared/kimiEfforts';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type {
  CodexConfigSnapshot,
  EngineConfigsSnapshot,
  EngineId,
  KimiConfigModel,
  KimiConfigProvider,
  KimiConfigSnapshot,
} from '@shared/types';
import { clearObservedEngineVersion, recordObservedEngineVersion } from '../engine/cliUpdateState';
import { isCodexAuthed } from '@shared/domain/engine';
import { codexActiveCustomProvider } from '@shared/engines/codex.manifest';
import { resolveSystemNodeAsync } from '../engine/systemNode';
import { sanitizePublicEndpointUrl } from '@shared/modelCatalog';
import { readOpencodeSnapshotAsync } from '../engine/opencode/resolveOpencode';
import { L } from '../i18n';
import { log } from '../log/logger';
import { readOmpSnapshotAsync } from '../engine/ompShared/resolveOmp';
import { readClaudeSnapshotAsync } from '../engine/claude/resolveClaude';
import { readDshSnapshotAsync } from '../engine/dsh/resolveDsh';
import { readPiSnapshotAsync } from '../engine/pi/resolvePi';
import { readAntigravityCliSnapshotAsync } from '../engine/antigravity/resolveAntigravity';
import { detectKap } from '../engine/kimi/KapServerHost';
import { claudeConfigDir, claudeStateFile } from '../engine/claude/claudeHome';
import { codexHomeDir } from '../engine/codex/codexHome';
import {
  invalidateCodexProviderCatalogCache,
  sanitizePublicBaseUrl,
  parseCodexCatalogFile,
  parseCodexProvidersFromDoc,
  sanitizeTomlError,
} from './codexProviders';
import {
  getCachedCodexRuntime,
  invalidateCodexRuntimeProbe,
  normalizeCodexAuthMode,
  probeCodexRuntimeAsync,
  type CodexRuntimeProbeOptions,
  type CodexRuntimeProbeResult,
} from '../engine/codex/codexCatalogProbe';
import { codexSpawnEnv, resolveCodexCli } from '../engine/codex/resolveCodex';
import { kimiSpawnEnv, resolveKimiCli } from '../engine/kimi/resolveKimi';
import { newestNpmPackage } from '../engine/npmGlobal';

type Json = Record<string, unknown>;

// ------------------------------------------------------- version probes
// kimi/codex 快照历来只读配置文件（不 spawn CLI）故无版本号；这里补上：
// 快路径读 npm 全局包 package.json（零 spawn、瞬时），兜底 `--version`
// 探测（PATH 安装等场景）。缓存策略同 resolveClaude：成功进程级缓存，
// 失败短 TTL（应用先启动、CLI 后安装无需重启即可检出）。

const versionCache = new Map<string, { value?: string; failedAt?: number; fingerprint?: string }>();
const versionProbes = new Map<string, Promise<string | undefined>>();
const versionInconclusive = new Map<string, boolean>();
const VERSION_FAIL_TTL = 300_000;
/** 作废代数：作废前发出的在途探测不得再把结果写回（替换窗口的失败读数）。 */
let versionGeneration = 0;

/** 作废 codex/kimi 的版本缓存 —— **引擎 CLI 升级成功后必须调用**。
 *  本模块的 `versionCache` 与 `cliVersionProbe` 一样在二进制/包指纹不变时缓存，
 *  升级后双保险作废。两条探测路径（npm 快路径 / `--version` 兜底）共用本缓存。 */
export function invalidateEngineConfigVersionCache(): void {
  versionGeneration++;
  versionCache.clear();
  versionProbes.clear();
  versionInconclusive.clear();
  invalidateCodexRuntimeProbe();
  invalidateCodexProviderCatalogCache();
}

function npmPkgHit(...segments: string[]) {
  return newestNpmPackage(segments.join('/'));
}

function cliVersionFingerprint(key: 'codex' | 'kimi'): { pkgVersion?: string; fingerprint: string } {
  const pkg = key === 'codex' ? npmPkgHit('@openai', 'codex') : npmPkgHit('@moonshot-ai', 'kimi-code');
  if (pkg) return { pkgVersion: pkg.version, fingerprint: `npm:${pkg.packageRoot}:${pkg.version}` };
  try {
    const spec = key === 'codex' ? resolveCodexCli(['--version']) : resolveKimiCli(['--version']);
    const env = key === 'codex' ? codexSpawnEnv((spec as { managedRoot?: string }).managedRoot) : kimiSpawnEnv(undefined, spec.command);
    return { fingerprint: `bin:${binaryStatFingerprint(spec.command, env, spec.args)}` };
  } catch {
    return { fingerprint: `err:${key}` };
  }
}

/** 从 `--version` 输出提取完整语义化版本串（保留尾巴与第四段，强制边界以防 `2.5.2.1` 误命中 `2.5.2`）。 */
export function parseCliSemver(stdout: string): string | undefined {
  return parseCliSemverToken(stdout);
}

function probeCliVersion(key: 'codex' | 'kimi'): string | undefined {
  const ctx = cliVersionFingerprint(key);
  const cached = versionCache.get(key);
  if (cached && cached.fingerprint === ctx.fingerprint) {
    if (cached.value) return cached.value;
    if (cached.failedAt && Date.now() - cached.failedAt < VERSION_FAIL_TTL) return undefined;
  } else if (cached) {
    versionCache.delete(key);
  }
  const gen = versionGeneration;
  if (ctx.pkgVersion) {
    if (gen === versionGeneration) versionCache.set(key, { value: ctx.pkgVersion, fingerprint: ctx.fingerprint });
    return ctx.pkgVersion;
  }
  try {
    const spec = key === 'codex' ? resolveCodexCli(['--version']) : resolveKimiCli(['--version']);
    const env = key === 'codex' ? codexSpawnEnv((spec as { managedRoot?: string }).managedRoot) : kimiSpawnEnv(undefined, spec.command);
    const res = spawnSync(spec.command, spec.args, {
      shell: spec.shell ?? false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10_000,
      env,
    });
    // 输出形如 `codex-cli 0.48.0` / `kimi-code 0.30.1-rc.1` — 抠第一个完整 semver。
    const ver = parseCliSemver(res.stdout ?? '');
    if (ver) {
      if (gen === versionGeneration) versionCache.set(key, { value: ver, fingerprint: ctx.fingerprint });
      return ver;
    }
  } catch {
    /* 探测失败 — 落失败缓存 */
  }
  if (gen === versionGeneration) versionCache.set(key, { failedAt: Date.now(), fingerprint: ctx.fingerprint });
  return undefined;
}

/** UI 快照版版本探测：走异步 spawn，不阻塞 Electron 主进程。 */
function probeCliVersionAsync(key: 'codex' | 'kimi'): Promise<string | undefined> {
  const ctx = cliVersionFingerprint(key);
  const cached = versionCache.get(key);
  if (cached && cached.fingerprint === ctx.fingerprint) {
    if (cached.value) return Promise.resolve(cached.value);
    if (cached.failedAt && Date.now() - cached.failedAt < VERSION_FAIL_TTL) return Promise.resolve(undefined);
  } else if (cached) {
    versionCache.delete(key);
  }
  const inflight = versionProbes.get(key);
  if (inflight) return inflight;
  const gen = versionGeneration;
  const probe = (async () => {
    if (ctx.pkgVersion) {
      if (gen === versionGeneration) {
        versionInconclusive.set(key, false);
        versionCache.set(key, { value: ctx.pkgVersion, fingerprint: ctx.fingerprint });
      }
      return ctx.pkgVersion;
    }
    try {
      const spec = key === 'codex' ? resolveCodexCli(['--version']) : resolveKimiCli(['--version']);
      const env = key === 'codex' ? codexSpawnEnv((spec as { managedRoot?: string }).managedRoot) : kimiSpawnEnv(undefined, spec.command);
      const res = await spawnProbe({ command: spec.command, args: spec.args, shell: spec.shell, env }, 10_000);
      if (res.timedOut || res.aborted) {
        if (gen === versionGeneration) versionInconclusive.set(key, true);
        return undefined;
      }
      // 输出形如 `codex-cli 0.48.0` / `kimi-code 0.30.1-rc.1` — 抠第一个完整 semver。
      const ver = parseCliSemver(res.stdout ?? '');
      if (ver) {
        if (gen === versionGeneration) {
          versionInconclusive.set(key, false);
          versionCache.set(key, { value: ver, fingerprint: ctx.fingerprint });
        }
        return ver;
      }
    } catch {
      /* 探测失败 — 落失败缓存 */
    }
    if (gen === versionGeneration) {
      versionInconclusive.set(key, false);
      versionCache.set(key, { failedAt: Date.now(), fingerprint: ctx.fingerprint });
    }
    return undefined;
  })().finally(() => {
    if (versionProbes.get(key) === probe) versionProbes.delete(key);
  });
  versionProbes.set(key, probe);
  return probe;
}

/** 读 TOML 并容忍 UTF-8 BOM（Windows 编辑器常见）。 */
function parseTomlFile(path: string): Json {
  return tomlParse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Json;
}

export function kimiHomeDir(): string {
  return process.env.KIMI_CODE_HOME ?? join(homedir(), '.kimi-code');
}

/** codex 的 home 目录：**单一实现**已下沉到 `engine/codex/codexHome`（零依赖，
 *  codec 层也要用；此处转出以保持既有导入面不变）。 */
export { claudeConfigDir, claudeStateFile, codexHomeDir };

// ------------------------------------------------------------- snapshots

/** provider type → `[providers.<id>.env]` 子表里的惯用凭据键名。用 `Map` 而非对象字面量：`type` 是用户
 *  手敲的自由字符串，原型链属性名（`constructor` / `toString` / `__proto__` …）在对象字面量上会取到继承值，
 *  `?? []` 救不回来、`.some` 直接抛。
 *  对齐 kimi-code 上游 endpoint 声明（`packages/core/src/llm/builtin/provider/endpoints.ts` +
 *  `llm-adapter/provider/provider-definition.ts` 的注册表，核对版本 2.6.3 / 2.8.1；上游
 *  `resolveEndpointDeclaration` 按声明顺序取第一个非空值）。未登记的 type 上游没有 endpoint 声明 → 无惯用键。
 *  只判「键存在且非空白」，绝不外传键名或值。 */
const KIMI_PROVIDER_ENV_TABLE_KEYS = new Map<string, readonly string[]>([
  ['kimi', ['KIMI_API_KEY']],
  ['anthropic', ['ANTHROPIC_API_KEY']],
  ['openai', ['OPENAI_API_KEY']],
  ['openai_responses', ['OPENAI_API_KEY']],
  ['google-genai', ['VERTEXAI_API_KEY', 'GOOGLE_API_KEY']],
  ['bedrock', ['AWS_BEARER_TOKEN_BEDROCK']],
]);

/** 上游 `ProtocolSchema` 的四个协议（`llm-adapter/protocol/protocol.ts`）。 */
const KIMI_PROTOCOLS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'openai_responses', 'google-genai']);

/** 上游注册了 provider definition 的 type（`provider-definition.ts` 的 registerProviderDefinition）。 */
const KIMI_REGISTERED_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  'kimi',
  'anthropic',
  'openai',
  'openai_responses',
  'google-genai',
  'bedrock',
]);

/** 非空白字符串（上游 nonEmptyString / nonEmpty 同口径：trim 后判空）。 */
function nonEmptyStr(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isJsonRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** OAuth 引用形状（上游 OAuthRefSchema：storage ∈ {file,keyring} + 非空 key）。只判形状，绝不读令牌。 */
function isOauthRef(v: unknown): boolean {
  if (!isJsonRecord(v)) return false;
  return (v.storage === 'file' || v.storage === 'keyring') && nonEmptyStr(v.key) !== undefined;
}

/** 进程环境变量有非空白值。`process.env` 的原型链属性（toString / constructor / __proto__ …）不是字符串，
 *  必须先判类型再 trim —— 否则一个 `api_key_env = "toString"` 会把整份快照抛进 catch、降级成「配置解析失败」。 */
function envHasValue(name: string): boolean {
  const value = process.env[name];
  return typeof value === 'string' && value.trim().length > 0;
}

const VERTEX_HOST_SUFFIX = '-aiplatform.googleapis.com';

/** Vertex AI 走 ADC（配置面无密钥字段）：上游要求 provider.env 同时给出 project 与 location
 *  （location 可由 base URL 的 aiplatform 主机名反推；base URL 取 `model.baseUrl ?? provider.baseUrl ??
 *  子表 GOOGLE_VERTEX_BASE_URL / GOOGLE_GEMINI_BASE_URL`），两者齐备才置 vertexai 并交给 SDK 的 ADC 凭证链。 */
function isVertexAmbient(envTable: Json, baseUrls: readonly (string | undefined)[]): boolean {
  if (nonEmptyStr(envTable.GOOGLE_CLOUD_PROJECT) === undefined) return false;
  if (nonEmptyStr(envTable.GOOGLE_CLOUD_LOCATION) !== undefined) return true;
  return baseUrls.some((url) => {
    if (url === undefined) return false;
    try {
      const host = new URL(url).hostname;
      // 上游取主机名里 suffix 之前那段作 location，空串不算（nonEmpty）。
      return host.endsWith(VERTEX_HOST_SUFFIX) && host.length > VERTEX_HOST_SUFFIX.length;
    } catch {
      return false;
    }
  });
}

/** bedrock 走 AWS 凭证链（配置面无密钥字段），但上游 `resolveEndpointBaseUrl` 解析不出 base URL
 *  （既无 model / provider / 子表 `AWS_BEDROCK_BASE_URL`，又无 region）时会在**解析模型阶段**直接抛
 *  CONFIG_INVALID —— 与凭据无关，故缺 region 且无 base URL 的 bedrock 不算就绪。
 *  region 取 `provider.env` 优先、进程环境兜底（上游 `{ ...process.env, ...provider.env }`）。 */
function isBedrockAmbient(envTable: Json, baseUrls: readonly (string | undefined)[]): boolean {
  if (baseUrls.some((url) => url !== undefined)) return true;
  return (
    nonEmptyStr(envTable.AWS_REGION) !== undefined ||
    nonEmptyStr(envTable.AWS_DEFAULT_REGION) !== undefined ||
    envHasValue('AWS_REGION') ||
    envHasValue('AWS_DEFAULT_REGION')
  );
}

/** 上游归属：`model.providerId ?? model.provider ?? default_provider`（resolveProviderContext / resolveModelForReady）。
 *  `provider_id` / `provider` 按上游用裸 `??`（空串也是有效 id ⇒ 必然 provider-missing）；`default_provider` 先 trim 判空。 */
function modelProviderId(m: Json, defaultProvider: string | undefined): string | undefined {
  const own = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const fallback = defaultProvider !== undefined && defaultProvider.trim().length > 0 ? defaultProvider : undefined;
  return own(m.provider_id) ?? own(m.provider) ?? fallback;
}

/** 模型条目在上游是否结构可用（对齐 `resolveProviderContext` + `resolveModelForReady` 的硬条件）：
 *  归属的 provider 必须存在（否则扁平模型须自带 base_url）、`name` / `model` 非空、`max_context_size` 为正整数、
 *  协议可解（模型 `protocol` 合法，或其 provider 的 type 已注册）。
 *  `overrides` 里唯一可覆盖的结构字段是 `max_context_size`（上游 `ModelOverrideSchema` 把 providerId /
 *  baseUrl / apiKey / oauth / protocol / name / aliases / provider / model / betaApi / upgrade 一并 omit，
 *  `effectiveModelConfig` 合并后这些键只可能来自 base）。只用于「模型级凭据算不算数」，不复刻其余校验。 */
function isModelStructurallyUsable(m: Json, providers: Json, defaultProvider: string | undefined): boolean {
  const providerId = modelProviderId(m, defaultProvider);
  let providerType: string | undefined;
  if (providerId !== undefined) {
    if (!Object.hasOwn(providers, providerId)) return false;
    const provider = providers[providerId];
    providerType = isJsonRecord(provider) ? str(provider.type) : undefined;
  } else if (nonEmptyStr(m.base_url) === undefined) {
    return false;
  }
  const overrides = isJsonRecord(m.overrides) ? m.overrides : undefined;
  const wireName = nonEmptyStr(m.name) ?? nonEmptyStr(m.model);
  if (wireName === undefined) return false;
  const context = num(overrides?.max_context_size) ?? num(m.max_context_size);
  if (context === undefined || !Number.isInteger(context) || context <= 0) return false;
  const protocol = str(m.protocol);
  if (protocol !== undefined) return KIMI_PROTOCOLS.has(protocol);
  return providerType !== undefined && KIMI_REGISTERED_PROVIDER_TYPES.has(providerType);
}

function readKimiConfigCore(version: string | undefined): KimiConfigSnapshot {
  const home = kimiHomeDir();
  const configPath = join(home, 'config.toml');
  const snap: KimiConfigSnapshot = { home, configPath, exists: existsSync(configPath), providers: [] };
  snap.version = version;
  // KAP 通道静态探测（同步、不 spawn）— 设置页/启动日志展示用。
  snap.kap = detectKap(home);
  if (!snap.exists) return snap;
  try {
    const doc = parseTomlFile(configPath);
    snap.defaultModel = str(doc.default_model);
    const providers = (doc.providers ?? {}) as Json;
    const models = (doc.models ?? {}) as Json;
    const defaultProvider = typeof doc.default_provider === 'string' ? doc.default_provider : undefined;
    const modelEntries = Object.entries(models).filter((entry): entry is [string, Json] => isJsonRecord(entry[1]));
    // 模型级凭据（上游 resolveModelAuthMaterial 最先读模型自身的 api_key / oauth）：恰好带其一才算有效，
    // 两者同设是冲突；且模型本身须结构可用。形状不合法（oauth 缺 storage / protocol 非法等）时上游
    // `buildValidated` 会丢弃**整个** `models` / `providers` 段（configService.ts），本端不复制 schema 校验，
    // 故对「整段已失效」的配置仍可能报 ready —— 已知取舍，坏配置由引擎自己报 CONFIG_INVALID。
    snap.hasModelAuth = modelEntries.some(([, m]) => {
      if (!isModelStructurallyUsable(m, providers, defaultProvider)) return false;
      const key = nonEmptyStr(m.api_key) !== undefined;
      return key ? m.oauth === undefined : isOauthRef(m.oauth);
    });
    for (const [id, rawProvider] of Object.entries(providers)) {
      const p = isJsonRecord(rawProvider) ? rawProvider : {};
      const envTable = isJsonRecord(p.env) ? p.env : {};
      const ownModels = modelEntries.filter(([, m]) => modelProviderId(m, defaultProvider) === id).map(([, m]) => m);
      // provider 未写 type 时，上游按「被解析的那个模型的 protocol」逐个解析 endpoint（model-auth.ts:50-58）。
      const declaredType = str(p.type);
      const typeCandidates =
        declaredType !== undefined
          ? [declaredType]
          : [
              ...new Set(
                ownModels
                  .map((m) => str(m.protocol))
                  .filter((protocol): protocol is string => protocol !== undefined && KIMI_PROTOCOLS.has(protocol)),
              ),
            ];
      const tableKey = typeCandidates.some((type) =>
        (KIMI_PROVIDER_ENV_TABLE_KEYS.get(type) ?? []).some((key) => nonEmptyStr(envTable[key]) !== undefined),
      );
      // 上游 base URL 链：model.baseUrl ?? provider.baseUrl ?? 子表 endpoint 键（resolveEndpointBaseUrl）。
      // 子表键必须**按 type 各取各的** —— bedrock 只认 `AWS_BEDROCK_BASE_URL`，google-genai 只认
      // `GOOGLE_VERTEX_BASE_URL` / `GOOGLE_GEMINI_BASE_URL`，混用会让一方把另一方的键当成自己的 base URL。
      const providerBaseUrl = nonEmptyStr(p.base_url);
      const modelBaseUrls = ownModels.map((m) => nonEmptyStr(m.base_url));
      const baseUrlsFor = (type: string): (string | undefined)[] =>
        type === 'bedrock'
          ? [providerBaseUrl, ...modelBaseUrls, nonEmptyStr(envTable.AWS_BEDROCK_BASE_URL)]
          : [
              providerBaseUrl,
              ...modelBaseUrls,
              nonEmptyStr(envTable.GOOGLE_VERTEX_BASE_URL),
              nonEmptyStr(envTable.GOOGLE_GEMINI_BASE_URL),
            ];
      const ambient = typeCandidates.some((type) =>
        type === 'bedrock'
          ? isBedrockAmbient(envTable, baseUrlsFor(type))
          : type === 'google-genai' && isVertexAmbient(envTable, baseUrlsFor(type)),
      );
      const inlineKey = nonEmptyStr(p.api_key) !== undefined;
      const envKeyName = nonEmptyStr(p.api_key_env);
      // 「声明了」与「形状合法」分开：上游判冲突只看 oauth 键是否在场；形状不合法时上游丢弃整个 providers 段。
      const oauthDeclared = p.oauth !== undefined;
      const oauth = isOauthRef(p.oauth);
      // 上游 declaredProviderCredential：api_key / api_key_env / oauth 三者互斥；env 子表键与 oauth 同设也判冲突。
      const declared = (inlineKey ? 1 : 0) + (envKeyName !== undefined ? 1 : 0) + (oauthDeclared ? 1 : 0);
      const providerSubtableBaseUrl =
        declaredType === 'bedrock'
          ? nonEmptyStr(envTable.AWS_BEDROCK_BASE_URL)
          : declaredType === 'google-genai'
            ? (nonEmptyStr(envTable.GOOGLE_VERTEX_BASE_URL) ?? nonEmptyStr(envTable.GOOGLE_GEMINI_BASE_URL))
            : undefined;
      const entry: KimiConfigProvider = {
        id,
        type: str(p.type) ?? 'kimi',
        // 配置诊断卡（设置 → 引擎）保留路径并仅剥 userinfo/query/fragment（与 Codex 卡一致）；
        // 聊天面 Tip / Host / 远端 wire 均再经 sanitizePublicEndpointUrl 收紧为仅 origin。
        baseUrl: sanitizePublicBaseUrl(providerBaseUrl ?? providerSubtableBaseUrl ?? ''),
        hasKey: inlineKey,
        // 生效顺序（上游 resolveModelAuthMaterial）：api_key > api_key_env > env 子表键 > oauth > 云厂商环境凭据。
        hasEnvKey: envKeyName !== undefined && envHasValue(envKeyName),
        hasEnvTableKey: tableKey && !inlineKey && envKeyName === undefined,
        hasOAuth: oauth,
        hasAmbientAuth: ambient && !inlineKey && envKeyName === undefined && !tableKey,
        conflict: declared > 1 || (tableKey && oauthDeclared),
        models: [],
      };
      for (const [alias, m] of modelEntries) {
        if (modelProviderId(m, defaultProvider) === id) {
          const modelProtocol = str(m.protocol) ?? declaredType;
          const modelSubtableBaseUrl =
            modelProtocol === 'bedrock'
              ? nonEmptyStr(envTable.AWS_BEDROCK_BASE_URL)
              : modelProtocol === 'google-genai'
                ? (nonEmptyStr(envTable.GOOGLE_VERTEX_BASE_URL) ?? nonEmptyStr(envTable.GOOGLE_GEMINI_BASE_URL))
                : undefined;
          const modelOrigin = sanitizePublicEndpointUrl(
            nonEmptyStr(m.base_url) ?? providerBaseUrl ?? modelSubtableBaseUrl,
          );
          entry.models.push({
            alias,
            model: str(m.model) ?? alias,
            maxContextSize: num(m.max_context_size),
            ...(modelOrigin ? { baseUrl: modelOrigin } : {}),
            ...kimiModelEfforts(m),
          });
        }
      }
      snap.providers.push(entry);
    }
  } catch (err) {
    const safeErr = sanitizeTomlError(err);
    log.warn('settings', 'engine config parse failed', { configPath: snap.configPath, reason: safeErr });
    snap.error = L('配置解析失败', 'Config parse failed') + `: ${safeErr}`;
  }
  return snap;
}

export function readKimiConfig(): KimiConfigSnapshot {
  return readKimiConfigCore(probeCliVersion('kimi'));
}

/** UI 快照版：版本探测走异步 spawn，不阻塞 Electron 主进程。 */
export function readKimiConfigAsync(): Promise<KimiConfigSnapshot> {
  return probeCliVersionAsync('kimi').then((version) => {
    const snap = readKimiConfigCore(version);
    if (version === undefined && versionInconclusive.get('kimi')) {
      snap.probeState = 'unknown';
    }
    return snap;
  });
}

/** 合成 kimi 模型的思考档位面板值域 —— 规则与 KAP 目录侧共用
 *  `@shared/kimiEfforts`（单一真源），此处只负责 config.toml 的取值口径：
 *  `overrides` 子块优先（托管刷新仅保留 overrides，本体值会被服务端重写）。 */
function kimiModelEfforts(m: Json): Pick<KimiConfigModel, 'efforts' | 'defaultEffort'> {
  const o = (m.overrides ?? {}) as Json;
  const domain = kimiEffortDomain({
    capabilities: (Array.isArray(m.capabilities) ? m.capabilities : []).map((c) => String(c)),
    supportEfforts: (Array.isArray(o.support_efforts) ? o.support_efforts : Array.isArray(m.support_efforts) ? m.support_efforts : []).map(
      (e) => String(e),
    ),
    defaultEffort: str(o.default_effort) ?? str(m.default_effort),
  });
  return domain ?? {};
}

function readCodexConfigCore(version: string | undefined, useRuntimeCache = true): CodexConfigSnapshot {
  const home = codexHomeDir();
  const configPath = join(home, 'config.toml');
  const snap: CodexConfigSnapshot = {
    home,
    configPath,
    exists: existsSync(configPath),
    authMode: 'none',
    providers: [],
  };
  snap.version = version;
  // auth.json（ChatGPT 登录 / API key / 企业凭据）与 config.toml 相互独立。
  // 上游 `codex-rs/protocol/src/auth.rs` 的 `auth_mode` 序列化为 camelCase（如 chatgptAuthTokens /
  // personalAccessToken / agentIdentity / bedrockApiKey / bedrockAccessKeys / headers），统一经
  // normalizeCodexAuthMode 兼容 camelCase 与历史 snake_case。
  const hasAuthPayload = (v: unknown): boolean =>
    typeof v === 'string' ? v.trim().length > 0 : Boolean(v && typeof v === 'object');
  try {
    const authPath = join(home, 'auth.json');
    if (existsSync(authPath)) {
      const auth = JSON.parse(readFileSync(authPath, 'utf8')) as Json;
      const declaredMode = normalizeCodexAuthMode(auth.auth_mode);
      if (declaredMode !== 'none') {
        snap.authMode = declaredMode;
      } else if (hasAuthPayload(auth.tokens) || hasAuthPayload(auth.token)) {
        snap.authMode = 'chatgpt';
      } else if (
        hasAuthPayload(auth.OPENAI_API_KEY) ||
        hasAuthPayload(auth.personal_access_token) ||
        hasAuthPayload(auth.agent_identity) ||
        hasAuthPayload(auth.bedrock_api_key) ||
        hasAuthPayload(auth.bedrock_access_keys)
      ) {
        snap.authMode = 'apikey';
      }
    }
  } catch {
    /* auth.json unreadable — leave 'none' */
  }
  // `codex app-server` 硬编码禁用 CODEX_API_KEY（enable_codex_api_key_env=false），仅接受 CODEX_ACCESS_TOKEN。
  if (snap.authMode === 'none' && process.env.CODEX_ACCESS_TOKEN?.trim()) {
    snap.authMode = 'apikey';
  }
  const applyRuntimeFallback = (runtime: CodexRuntimeProbeResult | undefined): void => {
    if (!runtime || runtime.error) return;
    if (runtime.authDegraded && !isCodexAuthed(snap.authMode)) {
      snap.authMode = 'unknown';
      snap.authProbeState = 'unknown';
    } else if (snap.authMode === 'none' && isCodexAuthed(runtime.authMode)) {
      snap.authMode = runtime.authMode;
    }
    if (runtime.requiresOpenaiAuth !== undefined) {
      snap.requiresOpenaiAuth = runtime.requiresOpenaiAuth;
    }
    if (!snap.catalogModels?.length && runtime.models.length > 0) {
      snap.catalogModels = runtime.models;
    }
  };
  snap.installed = version !== undefined;
  if (!snap.exists) {
    if (useRuntimeCache && version !== undefined) {
      applyRuntimeFallback(getCachedCodexRuntime(home, version));
    }
    return snap;
  }
  try {
    const doc = parseTomlFile(configPath);
    snap.model = str(doc.model);
    snap.reasoningEffort = str(doc.model_reasoning_effort);
    snap.activeProvider = str(doc.model_provider);
    snap.multiAgentV2 = featureFlag(doc, 'multi_agent_v2') ?? false;
    snap.multiAgent = featureFlag(doc, 'multi_agent') ?? true;
    snap.agentsEnabled = agentsFlag(doc) ?? true;
    const catalogRef = str(doc.model_catalog_json);
    if (catalogRef) {
      snap.catalogRef = catalogRef;
      snap.catalogModels = parseCodexCatalogFile(home, catalogRef);
    }
    const parsedProviders = parseCodexProvidersFromDoc(doc, {
      home,
      authMode: snap.authMode,
    });
    snap.providers = parsedProviders.providers;
    if (parsedProviders.explicitWebSearch) snap.explicitWebSearch = true;
    if (parsedProviders.providerConfigIssue) snap.providerConfigIssue = parsedProviders.providerConfigIssue;
  } catch (err) {
    const safeErr = sanitizeTomlError(err);
    log.warn('settings', 'engine config parse failed', { configPath: snap.configPath, reason: safeErr });
    snap.error = L('配置解析失败', 'Config parse failed') + `: ${safeErr}`;
  }
  if (useRuntimeCache && version !== undefined) {
    applyRuntimeFallback(getCachedCodexRuntime(home, version));
  }
  return snap;
}

export function readCodexConfig(): CodexConfigSnapshot {
  return readCodexConfigCore(probeCliVersion('codex'), true);
}

/** UI 快照版：版本探测走异步 spawn，不阻塞 Electron 主进程；
 *  官方订阅用户无 `model_catalog_json` 或凭据在系统 Keyring 时，
 *  经只读 `codex app-server` 探针补齐模型目录与登录态（按指纹缓存、8s 硬超时）。 */
export async function readCodexConfigAsync(opts?: {
  force?: boolean;
  skipRuntimeProbe?: boolean;
  probeRuntime?: (probeOpts: CodexRuntimeProbeOptions) => Promise<CodexRuntimeProbeResult>;
}): Promise<CodexConfigSnapshot> {
  const version = await probeCliVersionAsync('codex');
  const snap = readCodexConfigCore(version, false);
  if (version === undefined) {
    if (versionInconclusive.get('codex')) {
      snap.probeState = 'unknown';
      snap.authMode = 'unknown';
      snap.authProbeState = 'unknown';
      snap.catalogProbeState = 'unknown';
    }
    return snap;
  }
  const needsCatalog = !snap.catalogModels?.length;
  const activeCustom = codexActiveCustomProvider(snap);
  const activeCustomHasKey =
    activeCustom !== undefined && !activeCustom.invalidReason && (activeCustom.ready ?? activeCustom.hasKey) === true;
  const needsAuth = !isCodexAuthed(snap.authMode) && snap.requiresOpenaiAuth !== false && !activeCustomHasKey;
  if (opts?.skipRuntimeProbe) {
    if (needsAuth) {
      snap.authMode = 'unknown';
      snap.authProbeState = 'unknown';
    } else {
      snap.authProbeState = 'fresh';
    }
    snap.catalogProbeState = needsCatalog ? 'unknown' : 'fresh';
    return snap;
  }
  if (version !== undefined && (needsCatalog || needsAuth)) {
    const probe = opts?.probeRuntime ?? probeCodexRuntimeAsync;
    const runtime = await probe({ home: snap.home, version, force: opts?.force });
    if (!runtime.error) {
      if (runtime.authDegraded && needsAuth) {
        snap.authMode = 'unknown';
        snap.authProbeState = 'unknown';
      } else {
        if (!isCodexAuthed(snap.authMode) && isCodexAuthed(runtime.authMode)) {
          snap.authMode = runtime.authMode;
        }
        snap.authProbeState = 'fresh';
      }
      if (runtime.requiresOpenaiAuth !== undefined) {
        snap.requiresOpenaiAuth = runtime.requiresOpenaiAuth;
      }
      if (!snap.catalogModels?.length && runtime.models.length > 0) {
        snap.catalogModels = runtime.models;
      }
      snap.catalogProbeState = 'fresh';
    } else {
      if (needsAuth) {
        snap.authMode = 'unknown';
        snap.authProbeState = 'unknown';
      }
      if (needsCatalog) snap.catalogProbeState = 'unknown';
    }
  } else {
    snap.authProbeState = 'fresh';
    snap.catalogProbeState = 'fresh';
  }
  return snap;
}

/** 读取 [features].<key>：兼容布尔（features.key=true）与表形态
 *  （[features.key] enabled=true）两种 codex TOML 写法。 */
function featureFlag(doc: Json, key: string): boolean | undefined {
  const features = doc.features;
  if (!features || typeof features !== 'object') return undefined;
  const v = (features as Json)[key];
  if (typeof v === 'boolean') return v;
  if (v && typeof v === 'object' && typeof (v as Json).enabled === 'boolean') {
    return (v as Json).enabled as boolean;
  }
  return undefined;
}

/** 读取 [agents].enabled（兼容 agents = false / [agents] enabled=false）。 */
function agentsFlag(doc: Json): boolean | undefined {
  const agents = doc.agents;
  if (typeof agents === 'boolean') return agents;
  if (agents && typeof agents === 'object' && typeof (agents as Json).enabled === 'boolean') {
    return (agents as Json).enabled as boolean;
  }
  return undefined;
}

function observeEngineSnapshot<T extends object>(engine: EngineId, promise: Promise<T>): Promise<T> {
  return promise.then((snap) => {
    const rec = snap as { cliVersion?: unknown; version?: unknown; installed?: unknown };
    const ver =
      typeof rec.cliVersion === 'string' && rec.cliVersion.trim()
        ? rec.cliVersion
        : typeof rec.version === 'string' && rec.version.trim()
          ? rec.version
          : undefined;
    if (ver) recordObservedEngineVersion(engine, ver);
    // 仅在明确确认未安装（installed === false 且非 unknown 占位/超时）时清空已观察版本。
    else if (rec.installed === false && (rec as { probeState?: unknown }).probeState !== 'unknown') {
      clearObservedEngineVersion(engine);
    }
    return snap;
  });
}

function settleEngineProbe<T>(p: Promise<T>, budgetMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), budgetMs);
    timer.unref?.();
  });
  return Promise.race([p, guard]).then(
    (val) => {
      if (timer) clearTimeout(timer);
      return val;
    },
    () => {
      if (timer) clearTimeout(timer);
      return fallback;
    },
  );
}

/** 读全部引擎（或指定子集）的只读快照。
 *  `tier: 'fast'` 在总预算内预热全量异步 systemNode（零 spawnSync）并跳过重型 codex app-server 与 claude auth status；
 *  超时或未请求子集占位统一携带 `probeState: 'unknown'`，绝不折叠为确定未安装/空目录。 */
export async function readEngineConfigs(opts?: {
  claudeCliPath?: string;
  dshCliPath?: string;
  dshSourceDir?: string;
  piCliPath?: string;
  antigravityCliPath?: string;
  force?: boolean;
  tier?: 'fast' | 'full';
  engines?: readonly EngineId[];
}): Promise<EngineConfigsSnapshot> {
  const tier = opts?.tier ?? 'full';
  const fast = tier === 'fast';
  const totalBudgetMs = fast ? 3_500 : 12_000;
  const deadline = Date.now() + totalBudgetMs;
  const wanted = opts?.engines ? new Set<EngineId>(opts.engines) : undefined;
  const want = (id: EngineId): boolean => !wanted || wanted.has(id);

  // 预热异步系统 Node 多槽缓存（计入总预算，覆盖全部依赖 systemNode 的引擎 env var，零 spawnSync）。
  const prewarmVars: string[] = [];
  if (want('pi')) prewarmVars.push('PI_NODE');
  if (want('dsh')) prewarmVars.push('DSH_NODE');
  if (want('kimi')) prewarmVars.push('KIMI_NODE');
  if (want('opencode')) prewarmVars.push('OPENCODE_NODE');
  if (want('antigravity')) prewarmVars.push('AGY_NODE');
  if (prewarmVars.length > 0) {
    const prewarmBudget = Math.min(fast ? 1_200 : 2_500, Math.max(200, deadline - Date.now()));
    await Promise.all(prewarmVars.map((v) => resolveSystemNodeAsync(v, prewarmBudget).catch(() => undefined)));
  }

  const remainingBudgetMs = Math.max(300, deadline - Date.now());
  const codexHome = join(homedir(), '.codex');
  const dshDefaultHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  const unknownKimi: KimiConfigSnapshot = {
    home: join(homedir(), '.kimi-code'),
    exists: false,
    probeState: 'unknown',
    configPath: join(homedir(), '.kimi-code', 'config.toml'),
    providers: [],
  };
  const unknownCodex: CodexConfigSnapshot = {
    exists: false,
    probeState: 'unknown',
    configPath: join(codexHome, 'config.toml'),
    home: codexHome,
    authMode: 'unknown',
    authProbeState: 'unknown',
    catalogProbeState: 'unknown',
    providers: [],
  };
  const unknownOpencode = { installed: false, probeState: 'unknown' as const };
  const unknownOmp = { installed: false, probeState: 'unknown' as const };
  const unknownAntigravity = { installed: false, probeState: 'unknown' as const };
  const unknownClaude = {
    installed: false,
    probeState: 'unknown' as const,
    authMethod: 'unknown' as const,
    authProbeState: 'unknown' as const,
  };
  const unknownDsh = { installed: false, probeState: 'unknown' as const, home: dshDefaultHome };
  const unknownPi = { installed: false, probeState: 'unknown' as const };

  const [kimi, codex, opencode, omp, antigravity, claude, dsh, pi] = await Promise.all([
    want('kimi')
      ? settleEngineProbe(observeEngineSnapshot('kimi', readKimiConfigAsync()), remainingBudgetMs, unknownKimi)
      : Promise.resolve(unknownKimi),
    want('codex')
      ? settleEngineProbe(
          observeEngineSnapshot('codex', readCodexConfigAsync({ force: opts?.force, skipRuntimeProbe: fast })),
          remainingBudgetMs,
          unknownCodex,
        )
      : Promise.resolve(unknownCodex),
    want('opencode')
      ? settleEngineProbe(observeEngineSnapshot('opencode', readOpencodeSnapshotAsync()), remainingBudgetMs, unknownOpencode)
      : Promise.resolve(unknownOpencode),
    want('omp')
      ? settleEngineProbe(observeEngineSnapshot('omp', readOmpSnapshotAsync()), remainingBudgetMs, unknownOmp)
      : Promise.resolve(unknownOmp),
    want('antigravity')
      ? settleEngineProbe(
          observeEngineSnapshot('antigravity', readAntigravityCliSnapshotAsync(opts?.antigravityCliPath)),
          remainingBudgetMs,
          unknownAntigravity,
        )
      : Promise.resolve(unknownAntigravity),
    want('claude')
      ? settleEngineProbe(
          observeEngineSnapshot('claude', readClaudeSnapshotAsync(opts?.claudeCliPath, { skipAuthProbe: fast, force: opts?.force })),
          remainingBudgetMs,
          unknownClaude,
        )
      : Promise.resolve(unknownClaude),
    want('dsh')
      ? settleEngineProbe(
          observeEngineSnapshot('dsh', readDshSnapshotAsync({ cliPath: opts?.dshCliPath, sourceDir: opts?.dshSourceDir })),
          remainingBudgetMs,
          unknownDsh,
        )
      : Promise.resolve(unknownDsh),
    want('pi')
      ? settleEngineProbe(observeEngineSnapshot('pi', readPiSnapshotAsync(opts?.piCliPath)), remainingBudgetMs, unknownPi)
      : Promise.resolve(unknownPi),
  ]);
  return { kimi, codex, opencode, omp, antigravity, claude, dsh, pi };
}

// ---------------------------------------------------------------- utils

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' ? v : undefined;
}
