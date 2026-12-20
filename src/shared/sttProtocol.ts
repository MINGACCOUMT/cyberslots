/**
 * sttProtocol.ts — 双端共用实时语音转文字（STT）纯协议工具与客户端契约。
 *
 * 保持零 DOM / 零 Node 依赖，供桌面渲染层与移动端共同复用：
 *  - 音频降采样与纯 JS Base64 编解码；
 *  - 腾讯云预签名 URL 脱敏摘要；
 *  - Vertex AI Gemini Live setup / audio / end 报文组装与响应解析；
 *  - provider 中立的 VoiceClient / VoiceClientCallbacks 契约与持有器。
 */

import {
  buildVertexModelPath,
  GEMINI_TRANSCRIBE_LIVE_MODEL,
  type PublicSTTSettings,
  type STTLiveSessionOptions,
  type STTProviderType,
} from './stt';

/** provider 中立的语音客户端回调契约（桌面与移动端共用）。 */
export interface VoiceClientCallbacks {
  onReady?: () => void;
  /** interim 跳字；腾讯云透传分句类型（0=新分句开始 1=进行中），Vertex 归一化为 1。 */
  onInterim?: (text: string, sliceType?: number) => void;
  onFinal?: (text: string) => void;
  onError?: (err: Error) => void;
  onVolume?: (level: number) => void;
  /** 收尾冲刷窗口结束（收到结束标志 / 连接关闭 / 兜底超时），上层据此结算落框。 */
  onStopped?: () => void;
}

/** provider 中立的语音客户端接口。 */
export interface VoiceClient {
  /** 启动实时识别；若在握手完成前被 stop()/abort() 取消，promise 正常 resolve 而非 reject。 */
  start(sessionId: string, callbacks: VoiceClientCallbacks, options?: STTLiveSessionOptions): Promise<void>;
  stop(): void;
  abort(): void;
}

/** 从公开或完整 STT 配置提取通用识别选项（仅 Vertex 消费）。 */
export function resolveLiveOptions(
  stt: Pick<PublicSTTSettings, 'languageCodes' | 'customVocabulary'> | undefined,
): STTLiveSessionOptions {
  return {
    languageCodes: stt?.languageCodes ?? [],
    customVocabulary: stt?.customVocabulary ?? [],
  };
}

/**
 * provider 键控的语音客户端持有器（桌面与移动端共用）。
 * provider 变化时自动 abort 并丢弃旧实例，防止切换识别服务后静默沿用旧客户端。
 */
export class VoiceClientHolder {
  private client: VoiceClient | null = null;
  private provider: STTProviderType | undefined = undefined;
  private readonly createClient: (provider: STTProviderType) => VoiceClient;

  constructor(createClient: (provider: STTProviderType) => VoiceClient) {
    this.createClient = createClient;
  }

  acquire(provider: STTProviderType | undefined): VoiceClient {
    const normalized: STTProviderType = provider === 'gemini-vertex' ? 'gemini-vertex' : 'tencent-asr';
    if (this.client && this.provider === normalized) return this.client;
    if (this.client) {
      try {
        this.client.abort();
      } catch {
        // 中止失败不影响重建
      }
    }
    this.client = this.createClient(normalized);
    this.provider = normalized;
    return this.client;
  }

  current(): VoiceClient | null {
    return this.client;
  }

  stop(): void {
    this.client?.stop();
  }

  abort(): void {
    this.client?.abort();
  }

  release(): void {
    this.client = null;
    this.provider = undefined;
  }
}

/** 安全派发上层回调：UI/触觉异常绝不能阻断协议状态机推进与收尾结算。 */
export function safeSttDispatch(fn: (() => void) | undefined, onError?: (err: unknown) => void): void {
  try {
    fn?.();
  } catch (err) {
    onError?.(err);
  }
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(256);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

/** 纯 JS Base64 编码（无 btoa/Buffer 依赖）。 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  let out = '';
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < len ? bytes[i + 1]! : 0;
    const b2 = i + 2 < len ? bytes[i + 2]! : 0;
    out += B64_CHARS[b0 >> 2]!;
    out += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)]!;
    out += i + 1 < len ? B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)]! : '=';
    out += i + 2 < len ? B64_CHARS[b2 & 63]! : '=';
  }
  return out;
}

/** 纯 JS Base64 解码为 Uint8Array（无 atob/Buffer 依赖）。 */
export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;
  const outLen = Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
  const bytes = new Uint8Array(outLen);
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_LOOKUP[clean.charCodeAt(i)]!;
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)]!;
    const c2 = B64_LOOKUP[clean.charCodeAt(i + 2)]!;
    const c3 = B64_LOOKUP[clean.charCodeAt(i + 3)]!;
    if (p < outLen) bytes[p++] = (c0 << 2) | (c1 >> 4);
    if (p < outLen) bytes[p++] = ((c1 & 15) << 4) | (c2 >> 2);
    if (p < outLen) bytes[p++] = ((c2 & 3) << 6) | c3;
  }
  return bytes;
}

/** 线性插值重采样（sourceSampleRate → 16000Hz Int16 PCM）。 */
export function downsampleTo16k(input: Float32Array, sourceSampleRate: number): Int16Array {
  if (sourceSampleRate === 16000) {
    const result = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]!));
      result[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return result;
  }

  const ratio = sourceSampleRate / 16000;
  const newLength = Math.round(input.length / ratio);
  const result = new Int16Array(newLength);

  for (let i = 0; i < newLength; i++) {
    const origIndex = i * ratio;
    const indexLow = Math.floor(origIndex);
    const indexHigh = Math.min(indexLow + 1, input.length - 1);
    const weight = origIndex - indexLow;
    const val = input[indexLow]! * (1 - weight) + input[indexHigh]! * weight;
    const s = Math.max(-1, Math.min(1, val));
    result[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }

  return result;
}

/** 把预签名 URL 脱敏为可打印摘要：敏感查询参数只保留长度，且禁止覆盖 host/path。 */
export function summarizeAsrWsUrl(wsUrl: string): Record<string, unknown> {
  try {
    const u = new URL(wsUrl);
    const summary: Record<string, unknown> = { host: u.host, path: u.pathname };
    u.searchParams.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'path') return;
      summary[key] =
        lower === 'signature' ||
        lower === 'secretid' ||
        /secret|token|key|sig|auth|cred|pass|cookie|jwt/i.test(lower)
          ? `<len=${value.length}>`
          : value;
    });
    return summary;
  } catch {
    return { parseError: true };
  }
}

/** 组装 Vertex BidiGenerateContent setup 报文。 */
export function buildVertexSetupMessage(
  projectId: string,
  location: string,
  options?: STTLiveSessionOptions,
): Record<string, unknown> {
  const inputAudioTranscription: Record<string, unknown> = {};
  const languageCodes = options?.languageCodes?.filter((c) => typeof c === 'string' && c.trim().length > 0);
  const customVocabulary = options?.customVocabulary?.filter((c) => typeof c === 'string' && c.trim().length > 0);
  if (languageCodes && languageCodes.length > 0) inputAudioTranscription.language_codes = languageCodes;
  if (customVocabulary && customVocabulary.length > 0) inputAudioTranscription.custom_vocabulary = customVocabulary;

  return {
    setup: {
      model: buildVertexModelPath(projectId, location, GEMINI_TRANSCRIBE_LIVE_MODEL),
      generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription,
    },
  };
}

/** 组装 Vertex 音频分片报文。 */
export function buildVertexAudioMessage(base64Pcm: string): Record<string, unknown> {
  return {
    realtime_input: {
      audio: {
        mime_type: 'audio/pcm;rate=16000',
        data: base64Pcm,
      },
    },
  };
}

/** 组装 Vertex 音频流结束报文。 */
export function buildVertexAudioStreamEndMessage(): Record<string, unknown> {
  return { realtime_input: { audioStreamEnd: true } };
}

/** 从 Vertex 服务端帧提取 interim / final 转写文本（兼容 camelCase 与 snake_case）。 */
export function extractTranscript(msg: unknown): {
  interim?: string;
  final?: string;
} {
  if (!msg || typeof msg !== 'object') return {};
  const m = msg as Record<string, unknown>;
  const sc = (m.serverContent ?? m.server_content) as Record<string, unknown> | undefined;
  if (!sc) return {};

  const interimRaw = (sc.interimInputTranscription ?? sc.interim_input_transcription) as
    | Record<string, unknown>
    | undefined;
  const finalRaw = (sc.inputTranscription ?? sc.input_transcription) as Record<string, unknown> | undefined;

  const out: { interim?: string; final?: string } = {};
  if (interimRaw && typeof interimRaw.text === 'string') out.interim = interimRaw.text;
  if (finalRaw && typeof finalRaw.text === 'string') out.final = finalRaw.text;
  return out;
}

/** 严格校验 Vertex setupComplete / setup_complete 帧（仅接受 true 或非数组对象）。 */
export function isVertexSetupComplete(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const m = payload as Record<string, unknown>;
  const hasCamel = Object.prototype.hasOwnProperty.call(m, 'setupComplete');
  const hasSnake = Object.prototype.hasOwnProperty.call(m, 'setup_complete');
  if (!hasCamel && !hasSnake) return false;
  const val = hasCamel ? m.setupComplete : m.setup_complete;
  return val === true || (typeof val === 'object' && val !== null && !Array.isArray(val));
}

/** 从 Vertex 服务端帧或已解析对象提取可读错误（兼容 error / error_msg / errorMessage，跳过空串与数组）。 */
export function extractVertexServerError(rawOrPayload: string | Record<string, unknown>): string | null {
  let m: Record<string, unknown> | null = null;
  if (typeof rawOrPayload === 'string') {
    const trimmed = rawOrPayload.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      m = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  } else if (rawOrPayload && typeof rawOrPayload === 'object' && !Array.isArray(rawOrPayload)) {
    m = rawOrPayload;
  }
  if (!m) return null;
  for (const err of [m.error, m.error_msg, m.errorMessage]) {
    if (typeof err === 'string') {
      const trimmed = err.trim();
      if (trimmed) return trimmed;
      continue;
    }
    if (err && typeof err === 'object' && !Array.isArray(err)) {
      const e = err as Record<string, unknown>;
      const parts: string[] = [];
      if (typeof e.message === 'string' && e.message.trim()) parts.push(e.message.trim());
      if (typeof e.status === 'string' && e.status.trim()) parts.push(`status=${e.status.trim()}`);
      if (typeof e.code === 'number' || (typeof e.code === 'string' && e.code.trim())) parts.push(`code=${e.code}`);
      return parts.length > 0 ? parts.join('; ') : 'Unknown Vertex server error';
    }
  }
  return null;
}
