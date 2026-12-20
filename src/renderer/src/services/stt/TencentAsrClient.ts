/**
 * TencentAsrClient.ts — 桌面端腾讯云 ASR 实时语音转文字客户端。
 *
 * 桌面主进程仅签发 HMAC-SHA1 预签名 URL；渲染层直连腾讯云 WebSocket，
 * 音频、签名与识别正文均不落盘。
 */

import {
  base64ToBytes,
  safeSttDispatch,
  summarizeAsrWsUrl,
  type VoiceClientCallbacks,
} from '@shared/sttProtocol';
import { translate } from '../../i18n';
import { rlog } from '../../log/logger';
import { AudioCapture } from './AudioCapture';

const CONNECT_TIMEOUT_MS = 10_000;
const FLUSH_WINDOW_MS = 600;

const safeDispatch = (fn: (() => void) | undefined): void =>
  safeSttDispatch(fn, (err) =>
    rlog.warn('stt', 'voice callback error ignored', {
      err: err instanceof Error ? err.message : String(err),
    }),
  );

export class TencentAsrClient {
  private capture = new AudioCapture();
  private ws: WebSocket | null = null;
  private isRunning = false;
  private isConnected = false;
  private generation = 0;
  private connectTimer: number | null = null;
  private stopTimer: number | null = null;
  private stopFlushPending = false;
  private callbacks: VoiceClientCallbacks | null = null;
  private settleCanceledStart: (() => void) | null = null;
  private sessionId = '';
  private voiceId = '';

  async start(sessionId: string, callbacks: VoiceClientCallbacks): Promise<void> {
    if (this.isRunning) this.abort();

    const gen = ++this.generation;
    this.isRunning = true;
    this.isConnected = false;
    this.sessionId = sessionId;
    this.callbacks = callbacks;

    const signStart = Date.now();
    let signRes: { wsUrl: string; voiceId: string };
    try {
      signRes = await window.cyberslots.sttGetTencentSignedUrl();
      if (gen !== this.generation) return;
      if (!signRes?.wsUrl) {
        throw new Error(translate('sttStartFailed'));
      }
    } catch (err) {
      if (gen !== this.generation) return;
      rlog.warn('stt', 'failed to get tencent signed url', {
        sessionId,
        elapsedMs: Date.now() - signStart,
        err: err instanceof Error ? err.message : String(err),
      });
      this.isRunning = false;
      this.callbacks = null;
      throw err instanceof Error ? err : new Error(String(err));
    }

    if (gen !== this.generation) return;
    this.voiceId = signRes.voiceId;
    rlog.info('stt', 'tencent signed url issued', {
      sessionId,
      voiceId: signRes.voiceId,
      elapsedMs: Date.now() - signStart,
      url: summarizeAsrWsUrl(signRes.wsUrl),
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const connectStart = Date.now();
      let lastServerError: string | null = null;

      const clearTimer = (): void => {
        if (this.connectTimer !== null) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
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
                ws.send(base64ToBytes(base64Pcm).buffer);
              } catch (err) {
                rlog.warn('stt', 'send audio chunk failed', {
                  voiceId: this.voiceId,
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
        clearTimer();
        this.isConnected = true;
        rlog.info('stt', 'tencent asr ready', {
          voiceId: this.voiceId,
          elapsedMs: Date.now() - connectStart,
        });
        safeDispatch(callbacks.onReady);
        resolve();
        beginCapture(ws);
      };

      const fail = (err: Error): void => {
        if (!settled) {
          settled = true;
          this.settleCanceledStart = null;
          clearTimer();
          rlog.warn('stt', 'tencent asr connect failed', {
            voiceId: this.voiceId,
            elapsedMs: Date.now() - connectStart,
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
        clearTimer();
        resolve();
      };

      this.connectTimer = window.setTimeout(() => {
        fail(new Error(translate('sttConnectTimeout')));
      }, CONNECT_TIMEOUT_MS);

      try {
        const ws = new WebSocket(signRes.wsUrl);
        this.ws = ws;
        ws.binaryType = 'arraybuffer';

        ws.onmessage = (event: MessageEvent) => {
          try {
            if (this.ws !== ws) return;
            const rawText =
              typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);
            const parsed: unknown = JSON.parse(rawText);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            const payload = parsed as {
              code?: number;
              message?: string;
              result?: { slice_type?: number; voice_text_str?: string };
              final?: number;
            };

            if (typeof payload.code === 'number' && payload.code !== 0) {
              const errMsg = payload.message || `ASR error (code=${payload.code})`;
              lastServerError = `${errMsg} (code=${payload.code})`;
              rlog.warn('stt', 'tencent server error', { voiceId: this.voiceId, code: payload.code });
              fail(new Error(lastServerError));
              return;
            }

            if (!settled) {
              if (payload.code === 0) {
                finish(ws);
              } else {
                rlog.warn('stt', 'ignoring non-ack tencent first frame', { voiceId: this.voiceId });
              }
              return;
            }

            const res = payload.result;
            if (res && typeof res.voice_text_str === 'string') {
              const sliceType = res.slice_type ?? 1;
              if (res.slice_type === 2) {
                if (res.voice_text_str.length > 0) {
                  safeDispatch(() => callbacks.onFinal?.(res.voice_text_str!));
                }
              } else {
                safeDispatch(() => callbacks.onInterim?.(res.voice_text_str!, sliceType));
              }
            }

            if (payload.final === 1 && this.ws === ws) {
              rlog.info('stt', 'tencent asr final=1', { voiceId: this.voiceId });
              this.cleanup();
            }
          } catch (err) {
            rlog.warn('stt', 'parse tencent frame failed', {
              voiceId: this.voiceId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        };

        ws.onerror = () => {
          if (this.ws !== ws) return;
          if (!settled) {
            fail(new Error(lastServerError ?? translate('sttLiveError')));
          } else if (this.isConnected) {
            const cbs = this.callbacks;
            this.stopFlushPending = false;
            this.cleanup();
            safeDispatch(() => cbs?.onError?.(new Error(lastServerError ?? translate('sttLiveError'))));
          }
        };

        ws.onclose = (event: CloseEvent) => {
          rlog.info('stt', 'tencent ws closed', {
            voiceId: this.voiceId,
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
          const isAbnormal = this.isRunning && event.code !== 1000;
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
    rlog.info('stt', 'stopping tencent asr', { voiceId: this.voiceId });
    this.stopFlushPending = true;
    try {
      this.capture.stop();
    } catch (err) {
      rlog.warn('stt', 'stop capture failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }

    if (!this.isConnected) {
      this.cleanup();
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'end' }));
      } catch (err) {
        rlog.warn('stt', 'send end frame failed', {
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
    rlog.info('stt', 'aborting tencent asr', { voiceId: this.voiceId, sessionId: this.sessionId });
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
    this.isConnected = false;
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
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
