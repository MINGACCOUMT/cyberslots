/**
 * VertexLiveClient.ts — 移动端 Vertex AI Gemini Live 实时语音转文字客户端。
 *
 * 链路（零中继，音频不过桌面）：
 * 1. 向桌面 RPC 申请短期 access_token（stt.getVertexToken；桌面持 SA JSON 签名，
 *    只回 token，永不回私钥）
 * 2. 手机浏览器直连 Vertex Live WebSocket —— 注意凭据只能走**查询参数**：
 *    浏览器 `new WebSocket()` 无法设置 Authorization 头，而 Sec-WebSocket-Protocol
 *    已被服务端拒绝（2026-09-25 真机实测，见 scripts/probe-vertex-live.mjs）
 * 3. 收到 setupComplete 后启动麦克风采音（16kHz 16-bit PCM），base64 分片直发
 * 4. 实时接收 interimInputTranscription（跳字）与 inputTranscription（定稿）
 *
 * 与腾讯云客户端的差异：协议层完全不同（无 code=0 首帧、无 {type:'end'} 帧、
 * 无 slice_type 分句语义），故独立成文件而非参数化；但**代际作废、收尾冲刷、
 * 组件回调异常隔离**三项状态机设计完全沿用 STTClient 的既有契约。
 *
 * 日志约定：console.info('[stt-vertex] ...')，绝不打印 token 与音频内容。
 */

import { client } from '../../store/remoteStore';
import { AudioCapture } from './AudioCapture';
import { safeDispatch as safeSttDispatch, sttL, waitRpcReady } from './sttShared';
import {
  buildVertexLiveUrl,
  buildVertexModelPath,
  GEMINI_TRANSCRIBE_LIVE_MODEL,
  type STTLiveSessionOptions,
} from '@shared/stt';
import { isSameFrameInterimRedundant } from '@shared/sttInsert';
import {
  buildVertexAudioMessage,
  buildVertexAudioStreamEndMessage,
  buildVertexSetupMessage,
  extractTranscript,
  extractVertexServerError,
  isVertexSetupComplete,
} from '@shared/sttProtocol';

export {
  buildVertexAudioMessage,
  buildVertexAudioStreamEndMessage,
  buildVertexSetupMessage,
  extractTranscript,
};

export interface VertexLiveCallbacks {
  onReady?: () => void;
  /** 临时转写（跳字预览）。与腾讯云不同：无分句类型语义，恒为当前句全量替换。 */
  onInterim?: (text: string) => void;
  /** 定稿转写（停顿或轮次结束时下发）。 */
  onFinal?: (text: string) => void;
  onError?: (err: Error) => void;
  onVolume?: (level: number) => void;
  /** stop() 收尾冲刷窗口结束，上层据此结算文本落框。 */
  onStopped?: () => void;
}

/** token 申请超时 15s（桌面需访问 Google OAuth，跨境可能偏慢）。 */
const TOKEN_RPC_TIMEOUT_MS = 15_000;
/** WebSocket 握手 + setupComplete 超时。跨境链路（手机挂 VPN）给足 15s。 */
const SETUP_TIMEOUT_MS = 15_000;
/** stop() 后的收尾冲刷窗口：等最后的 inputTranscription 到达。 */
const FLUSH_WINDOW_MS = 800;

interface VertexTokenResult {
  accessToken: string;
  expiresInSec: number;
  projectId: string;
  location: string;
  model?: string;
}

const safeDispatch = (fn: (() => void) | undefined): void => safeSttDispatch('stt-vertex', fn);

export class VertexLiveClient {
  private capture: AudioCapture = new AudioCapture();
  private ws: WebSocket | null = null;
  private isRunning = false;
  private isSetupComplete = false;
  /** 代际号：每次 start 递增、cleanup 再递增。异步续段（等 RPC、换 token、握手）
   *  据此自我作废——旧流程迟到建连绝不能复活会话或重开麦克风。 */
  private generation = 0;
  private setupTimer: number | null = null;
  /** stop() 收尾冲刷定时器：必须跟踪并在 cleanup/start 时取消，否则旧定时器会在
   *  新会话中段触发 cleanup()，静默杀死新录音。 */
  private stopTimer: number | null = null;
  private stopFlushPending = false;
  private callbacks: VertexLiveCallbacks | null = null;
  private settleCanceledStart: (() => void) | null = null;
  private sessionId = '';
  private modelPath = '';
  private location = 'global';

  async start(
    sessionId: string,
    callbacks: VertexLiveCallbacks,
    options?: STTLiveSessionOptions,
  ): Promise<void> {
    if (this.isRunning) this.abort();

    const gen = ++this.generation;
    this.isRunning = true;
    this.isSetupComplete = false;
    this.sessionId = sessionId;
    this.callbacks = callbacks;

    // 1. 等 RPC 就绪
    try {
      await waitRpcReady();
    } catch (err) {
      if (gen !== this.generation) return;
      this.isRunning = false;
      this.callbacks = null;
      throw err;
    }
    if (gen !== this.generation) return;

    // 2. 向桌面申请短期 access_token
    console.info('[stt-vertex] 正在向桌面申请 Vertex access_token...', { sessionId });
    const tokenStart = Date.now();
    let tokenRes: VertexTokenResult;
    let url = '';
    let setupMsg: Record<string, unknown>;
    try {
      tokenRes = (await client.call('stt.getVertexToken', {}, TOKEN_RPC_TIMEOUT_MS)) as VertexTokenResult;
      if (gen !== this.generation) return;
      if (
        typeof tokenRes?.accessToken !== 'string' ||
        !tokenRes.accessToken.trim() ||
        typeof tokenRes.projectId !== 'string' ||
        !tokenRes.projectId.trim()
      ) {
        throw new Error(
          sttL(
            '桌面返回的 Vertex 令牌为空，请检查服务账号配置',
            'Desktop returned an empty Vertex token; please check your service account configuration',
          ),
        );
      }
      this.location =
        typeof tokenRes.location === 'string' && tokenRes.location.trim()
          ? tokenRes.location.trim()
          : 'global';
      this.modelPath = buildVertexModelPath(tokenRes.projectId, this.location, GEMINI_TRANSCRIBE_LIVE_MODEL);
      url = buildVertexLiveUrl(this.location, tokenRes.accessToken.trim());
      setupMsg = buildVertexSetupMessage(tokenRes.projectId, this.location, options);
    } catch (err) {
      if (gen !== this.generation) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn('[stt-vertex] 申请 Vertex token 失败', {
        elapsedMs: Date.now() - tokenStart,
        error: errMsg,
      });
      this.isRunning = false;
      this.callbacks = null;
      throw new Error(
        sttL(
          `无法获取 Vertex 访问令牌: ${errMsg}`,
          `Failed to get Vertex access token: ${errMsg}`,
        ),
      );
    }
    console.info('[stt-vertex] ✓ token 获取成功', {
      projectId: tokenRes.projectId,
      location: this.location,
      tokenElapsedMs: Date.now() - tokenStart,
      tokenLength: tokenRes.accessToken.trim().length,
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const setupStart = Date.now();
      let lastServerError: string | null = null;

      const clearSetupTimer = (): void => {
        if (this.setupTimer !== null) {
          clearTimeout(this.setupTimer);
          this.setupTimer = null;
        }
      };

      const beginCapture = (ws: WebSocket): void => {
        if (this.stopFlushPending || !this.isRunning || gen !== this.generation || this.ws !== ws) return;
        void this.capture
          .start({
            onChunk: (base64Pcm) => {
              if (gen !== this.generation || !this.isRunning || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
                return;
              }
              try {
                ws.send(JSON.stringify(buildVertexAudioMessage(base64Pcm)));
              } catch (err) {
                console.warn('[stt-vertex] 直推音频分片失败', err);
              }
            },
            onVolume: (vol) => {
              if (gen === this.generation && this.isRunning) safeDispatch(() => callbacks.onVolume?.(vol));
            },
            onError: (err) => {
              if (gen !== this.generation || !this.isRunning || this.ws !== ws) return;
              this.abort();
              safeDispatch(() => callbacks.onError?.(err));
            },
          })
          .catch((err) => {
            if (gen !== this.generation || !this.isRunning || this.ws !== ws) return;
            this.abort();
            safeDispatch(() => callbacks.onError?.(err instanceof Error ? err : new Error(String(err))));
          });
      };

      const finish = (ws: WebSocket): void => {
        if (settled) return;
        if (this.stopFlushPending || !this.isRunning || gen !== this.generation || this.ws !== ws) {
          console.info('[stt-vertex] setup 确认晚于中止/停止，已丢弃该轮连接');
          return;
        }
        settled = true;
        this.settleCanceledStart = null;
        clearSetupTimer();
        this.isSetupComplete = true;
        console.info('[stt-vertex] ✓ setupComplete，启动麦克风直推', {
          elapsedMs: Date.now() - setupStart,
        });
        safeDispatch(callbacks.onReady);
        resolve();
        beginCapture(ws);
      };

      const fail = (err: Error): void => {
        if (!settled) {
          settled = true;
          this.settleCanceledStart = null;
          clearSetupTimer();
          console.warn('[stt-vertex] Vertex 直连失败', {
            elapsedMs: Date.now() - setupStart,
            error: err.message,
          });
          this.stopFlushPending = false;
          this.cleanup();
          reject(err);
        } else {
          const cbs = this.callbacks;
          this.stopFlushPending = false;
          this.cleanup();
          safeDispatch(() => cbs?.onError?.(err));
        }
      };

      this.settleCanceledStart = () => {
        if (settled) return;
        settled = true;
        clearSetupTimer();
        resolve();
      };

      this.setupTimer = window.setTimeout(() => {
        fail(
          new Error(
            sttL(
              `连接 Vertex 语音识别服务超时（${SETUP_TIMEOUT_MS / 1000}s 内未收到 setupComplete）——请检查手机 VPN 是否正常、以及 Google 服务是否可达`,
              `Timed out connecting to Vertex speech recognition (no setupComplete within ${SETUP_TIMEOUT_MS / 1000}s) — please check your mobile VPN and reachability to Google services`,
            ),
          ),
        );
      }, SETUP_TIMEOUT_MS);

      try {
        const ws = new WebSocket(url);
        this.ws = ws;
        ws.binaryType = 'arraybuffer';

        ws.onopen = () => {
          if (this.ws !== ws || gen !== this.generation || !this.isRunning || this.stopFlushPending) return;
          console.info('[stt-vertex] WebSocket 已连接，发送 setup 报文', {
            handshakeElapsedMs: Date.now() - setupStart,
            model: this.modelPath,
          });
          try {
            ws.send(JSON.stringify(setupMsg));
          } catch (err) {
            fail(new Error(sttL(`发送 setup 报文失败: ${(err as Error).message}`, `Failed to send setup message: ${(err as Error).message}`)));
          }
        };

        ws.onmessage = (event: MessageEvent) => {
          try {
            if (this.ws !== ws) return;
            const rawText = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);
            const parsed: unknown = JSON.parse(rawText);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            const payload = parsed as Record<string, unknown>;

            // setupComplete 是握手完成信号（先于任何转写内容）
            if (!settled) {
              // setup 阶段的服务端错误（鉴权失败/模型不可用/参数非法）
              const errMsg = extractVertexServerError(payload);
              if (errMsg) {
                lastServerError = errMsg;
                fail(new Error(errMsg));
                return;
              }
              if (isVertexSetupComplete(payload)) {
                finish(ws);
              }
              return;
            }

            // 服务端错误帧
            const errMsg = extractVertexServerError(payload);
            if (errMsg) {
              lastServerError = errMsg;
              const cbs = this.callbacks;
              this.stopFlushPending = false;
              this.cleanup();
              safeDispatch(() => cbs?.onError?.(new Error(errMsg)));
              return;
            }

            const { interim, final } = extractTranscript(payload);
            const hasFinal = typeof final === 'string' && final.length > 0;
            if (hasFinal) {
              safeDispatch(() => callbacks.onFinal?.(final));
              if (this.ws !== ws) return;
            }
            if (typeof interim === 'string' && (interim.trim().length > 0 || !hasFinal)) {
              const isDupOfFinal = hasFinal && isSameFrameInterimRedundant(final, interim);
              if (!isDupOfFinal) {
                safeDispatch(() => callbacks.onInterim?.(interim));
              }
            }
          } catch (err) {
            console.warn('[stt-vertex] 解析服务端帧失败', err);
          }
        };

        ws.onerror = () => {
          if (this.ws !== ws) return;
          console.warn('[stt-vertex] WebSocket onerror', {
            readyState: ws.readyState,
            settled,
            lastServerError,
          });
          if (!settled) {
            fail(
              new Error(
                lastServerError ??
                  sttL(
                    'Vertex 语音识别连接失败（WebSocket 握手被拒）——请检查服务账号配置、项目是否已启用 Vertex AI API，以及手机 VPN',
                    'Vertex speech recognition connection failed (WebSocket handshake rejected) — check service account configuration, Vertex AI API enablement, and your mobile VPN',
                  ),
              ),
            );
          } else if (this.isSetupComplete) {
            const cbs = this.callbacks;
            this.stopFlushPending = false;
            this.cleanup();
            safeDispatch(() => cbs?.onError?.(new Error(lastServerError ?? sttL('Vertex 语音识别连接发生异常', 'Vertex speech recognition connection error'))));
          }
        };

        ws.onclose = (event: CloseEvent) => {
          console.info('[stt-vertex] WebSocket 已关闭', {
            code: event.code,
            reason: event.reason || '(空)',
            wasClean: event.wasClean,
            settled,
          });
          if (this.ws !== ws) return;
          if (!settled) {
            fail(
              new Error(
                lastServerError ??
                  sttL(
                    `Vertex 连接在 setup 前被关闭 (code=${event.code}, reason=${event.reason || '未知'})——常见于令牌无效或网络中间设备拦截 WS 帧`,
                    `Vertex connection closed before setup completed (code=${event.code}, reason=${event.reason || 'unknown'}) — often due to an invalid token or network interception of WS frames`,
                  ),
              ),
            );
            return;
          }
          // 正常关闭（1000/1005）不报错；异常关闭才提示
          const cbs = this.callbacks;
          const isAbnormal = this.isRunning && event.code !== 1000 && event.code !== 1005;
          if (isAbnormal) this.stopFlushPending = false;
          this.cleanup();
          if (isAbnormal) {
            safeDispatch(() =>
              cbs?.onError?.(
                new Error(
                  lastServerError
                    ? sttL(`${lastServerError}（连接已关闭 code=${event.code}）`, `${lastServerError} (connection closed, code=${event.code})`)
                    : sttL(
                        `Vertex 连接意外断开 (code=${event.code})——请检查手机 VPN 与网络稳定性`,
                        `Vertex connection dropped unexpectedly (code=${event.code}) — please check your mobile VPN and network stability`,
                      ),
                ),
              ),
            );
          }
        };
      } catch (err) {
        fail(err as Error);
      }
    });
  }

  stop(): void {
    if (!this.isRunning || this.stopFlushPending) return;
    console.info('[stt-vertex] 正在结束语音识别（发送 audioStreamEnd）...');

    // 先停采集把末尾残余样本推出去，再发结束帧（顺序反了尾包会落在 end 之后被丢弃）
    this.stopFlushPending = true;
    try {
      this.capture.stop();
    } catch (err) {
      console.warn('[stt-vertex] 停止采集失败（继续走收尾流程）', err);
    }

    if (!this.isSetupComplete) {
      this.cleanup();
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(buildVertexAudioStreamEndMessage()));
      } catch (err) {
        console.warn('[stt-vertex] 发送 audioStreamEnd 失败', err);
      }
    }

    if (this.stopTimer !== null) clearTimeout(this.stopTimer);
    this.stopTimer = window.setTimeout(() => {
      this.stopTimer = null;
      this.cleanup();
    }, FLUSH_WINDOW_MS);
  }

  abort(): void {
    console.info('[stt-vertex] 中止语音识别', { sessionId: this.sessionId });
    this.cleanup();
  }

  private cleanup(): void {
    // 代际递增：让在途 start() 异步续段自我作废
    this.generation += 1;
    if (this.stopTimer !== null) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    const flushCompleted = this.stopFlushPending;
    this.stopFlushPending = false;
    this.isRunning = false;
    this.isSetupComplete = false;
    if (this.setupTimer !== null) {
      clearTimeout(this.setupTimer);
      this.setupTimer = null;
    }
    const settleCanceled = this.settleCanceledStart;
    this.settleCanceledStart = null;
    const cbs = this.callbacks;
    this.callbacks = null;
    this.capture.stop();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'client cleanup');
        }
      } catch {
        // 忽略
      }
    }
    settleCanceled?.();
    if (flushCompleted) {
      safeDispatch(() => cbs?.onStopped?.());
    }
  }
}
