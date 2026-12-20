/**
 * VertexLiveClient.ts — 桌面端 Vertex AI Gemini Live 实时语音转文字客户端。
 *
 * 桌面主进程仅签发短期 access_token（私钥永不出主进程）；
 * 渲染层直连 Vertex Live WebSocket，音频与识别正文均不落盘。
 */

import { buildVertexLiveUrl, type STTLiveSessionOptions } from '@shared/stt';
import { isSameFrameInterimRedundant } from '@shared/sttInsert';
import {
  buildVertexAudioMessage,
  buildVertexAudioStreamEndMessage,
  buildVertexSetupMessage,
  extractTranscript,
  extractVertexServerError,
  isVertexSetupComplete,
  safeSttDispatch,
  type VoiceClientCallbacks,
} from '@shared/sttProtocol';
import { translate } from '../../i18n';
import { rlog } from '../../log/logger';
import { AudioCapture } from './AudioCapture';

const SETUP_TIMEOUT_MS = 15_000;
const FLUSH_WINDOW_MS = 800;

const safeDispatch = (fn: (() => void) | undefined): void =>
  safeSttDispatch(fn, (err) =>
    rlog.warn('stt-vertex', 'voice callback error ignored', {
      err: err instanceof Error ? err.message : String(err),
    }),
  );

export class VertexLiveClient {
  private capture = new AudioCapture();
  private ws: WebSocket | null = null;
  private isRunning = false;
  private isSetupComplete = false;
  private generation = 0;
  private setupTimer: number | null = null;
  private stopTimer: number | null = null;
  private stopFlushPending = false;
  private callbacks: VoiceClientCallbacks | null = null;
  private settleCanceledStart: (() => void) | null = null;
  private sessionId = '';

  async start(
    sessionId: string,
    callbacks: VoiceClientCallbacks,
    options?: STTLiveSessionOptions,
  ): Promise<void> {
    if (this.isRunning) this.abort();

    const gen = ++this.generation;
    this.isRunning = true;
    this.isSetupComplete = false;
    this.sessionId = sessionId;
    this.callbacks = callbacks;

    const tokenStart = Date.now();
    let tokenRes: { accessToken: string; expiresInSec: number; projectId: string; location: string; model: string };
    let location = 'global';
    let url = '';
    let setupMsg: Record<string, unknown>;
    try {
      tokenRes = await window.cyberslots.sttGetVertexToken();
      if (gen !== this.generation) return;
      if (
        typeof tokenRes?.accessToken !== 'string' ||
        !tokenRes.accessToken.trim() ||
        typeof tokenRes.projectId !== 'string' ||
        !tokenRes.projectId.trim()
      ) {
        throw new Error(translate('sttStartFailed'));
      }
      location =
        typeof tokenRes.location === 'string' && tokenRes.location.trim()
          ? tokenRes.location.trim()
          : 'global';
      url = buildVertexLiveUrl(location, tokenRes.accessToken.trim());
      setupMsg = buildVertexSetupMessage(tokenRes.projectId, location, options);
    } catch (err) {
      if (gen !== this.generation) return;
      rlog.warn('stt-vertex', 'failed to get vertex token', {
        sessionId,
        elapsedMs: Date.now() - tokenStart,
        err: err instanceof Error ? err.message : String(err),
      });
      this.isRunning = false;
      this.callbacks = null;
      throw err instanceof Error ? err : new Error(String(err));
    }

    rlog.info('stt-vertex', 'vertex token issued', {
      sessionId,
      projectId: tokenRes.projectId,
      location,
      elapsedMs: Date.now() - tokenStart,
      tokenLength: tokenRes.accessToken.length,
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
              if (
                gen !== this.generation ||
                !this.isRunning ||
                this.ws !== ws ||
                ws.readyState !== WebSocket.OPEN
              ) {
                return;
              }
              try {
                ws.send(JSON.stringify(buildVertexAudioMessage(base64Pcm)));
              } catch (err) {
                rlog.warn('stt-vertex', 'send audio chunk failed', {
                  err: err instanceof Error ? err.message : String(err),
                });
              }
            },
            onVolume: (vol) => {
              if (gen === this.generation && this.isRunning) {
                safeDispatch(() => callbacks.onVolume?.(vol));
              }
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
          return;
        }
        settled = true;
        this.settleCanceledStart = null;
        clearSetupTimer();
        this.isSetupComplete = true;
        rlog.info('stt-vertex', 'vertex setup complete', { elapsedMs: Date.now() - setupStart });
        safeDispatch(callbacks.onReady);
        resolve();
        beginCapture(ws);
      };

      const fail = (err: Error): void => {
        if (!settled) {
          settled = true;
          this.settleCanceledStart = null;
          clearSetupTimer();
          rlog.warn('stt-vertex', 'vertex connect failed', {
            elapsedMs: Date.now() - setupStart,
            err: err.message,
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
        fail(new Error(translate('sttConnectTimeout')));
      }, SETUP_TIMEOUT_MS);

      try {
        const ws = new WebSocket(url);
        this.ws = ws;
        ws.binaryType = 'arraybuffer';

        ws.onopen = () => {
          if (this.ws !== ws || gen !== this.generation || !this.isRunning || this.stopFlushPending) return;
          try {
            ws.send(JSON.stringify(setupMsg));
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        };

        ws.onmessage = (event: MessageEvent) => {
          try {
            if (this.ws !== ws) return;
            const rawText =
              typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);

            const parsed: unknown = JSON.parse(rawText);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            const payload = parsed as Record<string, unknown>;

            if (!settled) {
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
                safeDispatch(() => callbacks.onInterim?.(interim, 1));
              }
            }
          } catch (err) {
            rlog.warn('stt-vertex', 'parse vertex frame failed', {
              err: err instanceof Error ? err.message : String(err),
            });
          }
        };

        ws.onerror = () => {
          if (this.ws !== ws) return;
          if (!settled) {
            fail(new Error(lastServerError ?? translate('sttLiveError')));
          } else if (this.isSetupComplete) {
            const cbs = this.callbacks;
            this.stopFlushPending = false;
            this.cleanup();
            safeDispatch(() => cbs?.onError?.(new Error(lastServerError ?? translate('sttLiveError'))));
          }
        };

        ws.onclose = (event: CloseEvent) => {
          rlog.info('stt-vertex', 'vertex ws closed', {
            code: event.code,
            wasClean: event.wasClean,
            settled,
          });
          if (this.ws !== ws) return;
          if (!settled) {
            fail(new Error(lastServerError ?? `${translate('sttLiveError')} (code=${event.code})`));
            return;
          }
          const cbs = this.callbacks;
          const isAbnormal = this.isRunning && event.code !== 1000 && event.code !== 1005;
          if (isAbnormal) this.stopFlushPending = false;
          this.cleanup();
          if (isAbnormal) {
            safeDispatch(() =>
              cbs?.onError?.(
                new Error(lastServerError ?? `${translate('sttLiveError')} (code=${event.code})`),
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
    rlog.info('stt-vertex', 'stopping vertex live');
    this.stopFlushPending = true;
    try {
      this.capture.stop();
    } catch (err) {
      rlog.warn('stt-vertex', 'stop capture failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }

    // setup 尚未完成：无已建立音频流需要冲刷，直接关闭连接并触发一次 onStopped 结算。
    if (!this.isSetupComplete) {
      this.cleanup();
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(buildVertexAudioStreamEndMessage()));
      } catch (err) {
        rlog.warn('stt-vertex', 'send audioStreamEnd failed', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (this.stopTimer !== null) clearTimeout(this.stopTimer);
    this.stopTimer = window.setTimeout(() => {
      this.stopTimer = null;
      this.cleanup();
    }, FLUSH_WINDOW_MS);
  }

  abort(): void {
    rlog.info('stt-vertex', 'aborting vertex live', { sessionId: this.sessionId });
    this.cleanup();
  }

  private cleanup(): void {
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
        /* ignore */
      }
    }
    settleCanceled?.();
    if (flushCompleted) {
      safeDispatch(() => cbs?.onStopped?.());
    }
  }
}
