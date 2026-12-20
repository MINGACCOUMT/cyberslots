/**
 * AudioCapture.ts — 桌面端 Web Audio 16kHz 16-bit PCM 采集器。
 *
 * 复用 `@shared/sttProtocol` 的纯函数降采样与 base64 编码；
 * 日志仅记错误摘要，音频内容绝不落盘。
 */

import { arrayBufferToBase64, downsampleTo16k } from '@shared/sttProtocol';
import { rlog } from '../../log/logger';

export interface AudioCaptureCallbacks {
  onChunk: (base64Pcm: string) => void;
  onVolume?: (level: number) => void;
  onError?: (err: Error) => void;
}

export class AudioCapture {
  private audioCtx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private antiAliasFilter: BiquadFilterNode | null = null;
  private silentGain: GainNode | null = null;
  private callbacks: AudioCaptureCallbacks | null = null;
  private isRecording = false;
  private generation = 0;
  private stoppedStreams = new WeakSet<MediaStream>();
  private closedCtxs = new WeakSet<AudioContext>();
  private pendingSamples: number[] = [];
  private readonly targetChunkSamples = 1600; // 16kHz × 100ms

  private stopStreamOnce(stream: MediaStream): void {
    if (this.stoppedStreams.has(stream)) return;
    this.stoppedStreams.add(stream);
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
  }

  private closeCtxOnce(audioCtx: AudioContext): void {
    if (this.closedCtxs.has(audioCtx)) return;
    this.closedCtxs.add(audioCtx);
    try {
      void Promise.resolve(audioCtx.close()).catch(() => {});
    } catch {
      /* ignore */
    }
  }

  async start(callbacks: AudioCaptureCallbacks): Promise<void> {
    // 含 resume()/getUserMedia() 挂起态在内的在途资源均须先释放，防止重入覆盖引用导致旧资源泄漏。
    if (this.isRecording || this.stream || this.audioCtx || this.callbacks) {
      this.stop();
    }
    const gen = ++this.generation;
    this.callbacks = callbacks;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          sampleSize: 16,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (gen !== this.generation) {
        this.stopStreamOnce(stream);
        return;
      }
      this.stream = stream;

      const AudioCtxClass =
        window.AudioContext ??
        ('webkitAudioContext' in window
          ? (window.webkitAudioContext as typeof AudioContext)
          : AudioContext);
      let audioCtx: AudioContext;
      try {
        audioCtx = new AudioCtxClass({ sampleRate: 16000 });
      } catch {
        audioCtx = new AudioCtxClass();
      }
      this.audioCtx = audioCtx;
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }
      if (gen !== this.generation) {
        if (this.audioCtx === audioCtx) this.audioCtx = null;
        this.closeCtxOnce(audioCtx);
        if (this.stream === stream) this.stream = null;
        this.stopStreamOnce(stream);
        return;
      }

      const source = audioCtx.createMediaStreamSource(stream);
      this.source = source;
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      this.processor = processor;

      processor.onaudioprocess = (e) => {
        if (!this.isRecording || gen !== this.generation) return;
        const inputData = e.inputBuffer.getChannelData(0);

        let sum = 0;
        for (let i = 0; i < inputData.length; i++) {
          const sample = inputData[i]!;
          sum += sample * sample;
        }
        const rms = Math.sqrt(sum / Math.max(1, inputData.length));
        callbacks.onVolume?.(Math.min(1, rms * 4.5));
        if (!this.isRecording || gen !== this.generation) return;

        const pcm16 = downsampleTo16k(inputData, audioCtx.sampleRate);
        for (let i = 0; i < pcm16.length; i++) {
          this.pendingSamples.push(pcm16[i]!);
        }

        while (this.pendingSamples.length >= this.targetChunkSamples) {
          if (!this.isRecording || gen !== this.generation) return;
          const chunk = this.pendingSamples.splice(0, this.targetChunkSamples);
          callbacks.onChunk(arrayBufferToBase64(new Int16Array(chunk).buffer));
        }
      };

      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      this.silentGain = silentGain;

      let lastNode: AudioNode = source;
      if (audioCtx.sampleRate !== 16000) {
        const filter = audioCtx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = 7500;
        filter.Q.value = 0.707;
        source.connect(filter);
        lastNode = filter;
        this.antiAliasFilter = filter;
      }

      lastNode.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(audioCtx.destination);
      if (gen !== this.generation) return;
      this.isRecording = true;
    } catch (err) {
      if (gen !== this.generation) return;
      this.stop();
      if (callbacks.onError) {
        callbacks.onError(err as Error);
      } else {
        throw err;
      }
    }
  }

  stop(): void {
    this.generation += 1;
    this.isRecording = false;

    // 先快照并清空状态再派发尾包，防止 onChunk 内重入 stop() 双发尾包或栈溢出。
    const pending = this.pendingSamples;
    const cbs = this.callbacks;
    this.pendingSamples = [];
    this.callbacks = null;
    if (pending.length > 0 && cbs?.onChunk) {
      try {
        cbs.onChunk(arrayBufferToBase64(new Int16Array(pending).buffer));
      } catch (err) {
        rlog.warn('stt', 'flush trailing audio chunk failed', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (this.processor) {
      this.processor.onaudioprocess = null;
    }

    for (const node of [this.processor, this.antiAliasFilter, this.source, this.silentGain]) {
      if (!node) continue;
      try {
        node.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.processor = null;
    this.antiAliasFilter = null;
    this.source = null;
    this.silentGain = null;

    if (this.stream) {
      this.stopStreamOnce(this.stream);
      this.stream = null;
    }

    if (this.audioCtx) {
      this.closeCtxOnce(this.audioCtx);
      this.audioCtx = null;
    }
  }
}
