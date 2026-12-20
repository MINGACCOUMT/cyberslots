// @vitest-environment jsdom
/**
 * desktopSttClients.test.ts — 真实桌面 STT 客户端与 AudioCapture 对抗性单测：
 * 1. AudioCapture：getUserMedia / resume 等待期间 stop() 立即释放迟到轨道与 AudioContext，不置录音态；
 * 2. TencentAsrClient：WS onopen 不推音频、忽略无 code=0 的首帧、握手前 stop() 阻止 onReady 与采音、失败关闭 socket 且不派发 onStopped；
 * 3. VertexLiveClient：拒绝错误文本里伪造的 setupComplete、同帧 final+interim 去重、握手前 stop() 阻止 onReady 与采音、失败关闭 socket 且不派发 onStopped。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildVertexLiveHost } from '@shared/stt';
import { AudioCapture } from './AudioCapture';
import { TencentAsrClient } from './TencentAsrClient';
import { VertexLiveClient } from './VertexLiveClient';

const mockGetUserMedia = vi.fn<() => Promise<MediaStream>>();

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  binaryType = 'blob';
  url: string;
  sent: unknown[] = [];
  closed = false;
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data: unknown): void {
    this.sent.push(data);
  }
  close(code = 1000, reason = ''): void {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason, wasClean: true } as CloseEvent);
  }
  triggerOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }
  triggerMessage(data: unknown): void {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent);
  }
  triggerError(): void {
    this.onerror?.(new Event('error'));
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate = 16000;
  state: AudioContextState = 'suspended';
  closed = false;
  destination = {};
  resumeImpl: () => Promise<void> = async () => {
    this.state = 'running';
  };
  constructor() {
    FakeAudioContext.instances.push(this);
  }
  async resume(): Promise<void> {
    await this.resumeImpl();
  }
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  createScriptProcessor() {
    return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null };
  }
  createGain() {
    return { gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
  }
  createBiquadFilter() {
    return { type: 'lowpass', frequency: { value: 0 }, Q: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
  }
  async close(): Promise<void> {
    this.closed = true;
    this.state = 'closed';
  }
}

function makeFakeStream(): { stream: MediaStream; stopTrack: ReturnType<typeof vi.fn> } {
  const stopTrack = vi.fn();
  const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
  return { stream, stopTrack };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakeAudioContext.instances = [];
  mockGetUserMedia.mockReset();
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: mockGetUserMedia },
  });
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sttGetTencentSignedUrl: vi.fn(async () => ({
      wsUrl: 'wss://asr.cloud.tencent.com/asr/v2/125?signature=sig',
      voiceId: 'v-1',
    })),
    sttGetVertexToken: vi.fn(async () => ({
      accessToken: 'tok-123',
      expiresInSec: 3600,
      projectId: 'proj-1',
      location: 'global',
      model: 'gemini-3.5-transcribe-live-preview',
    })),
    logWrite: vi.fn(),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('AudioCapture · 异步代际隔离', () => {
  it('getUserMedia 等待期间调用 stop()，迟到轨道立即被 stop 且不会创建 AudioContext', async () => {
    let resolveStream!: (s: MediaStream) => void;
    mockGetUserMedia.mockImplementation(
      () => new Promise<MediaStream>((resolve) => { resolveStream = resolve; }),
    );
    const capture = new AudioCapture();
    const startPromise = capture.start({ onChunk: vi.fn() });
    capture.stop();

    const { stream, stopTrack } = makeFakeStream();
    resolveStream(stream);
    await startPromise;

    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances).toHaveLength(0);
  });

  it('audioCtx.resume() 等待期间调用 stop()，迟到上下文与轨道立即释放', async () => {
    const { stream, stopTrack } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    let resolveResume!: () => void;
    const origResume = FakeAudioContext.prototype.resume;
    FakeAudioContext.prototype.resume = () =>
      new Promise<void>((resolve) => { resolveResume = resolve; });

    try {
      const capture = new AudioCapture();
      const startPromise = capture.start({ onChunk: vi.fn() });
      await Promise.resolve();
      capture.stop();
      resolveResume();
      await startPromise;

      expect(stopTrack).toHaveBeenCalledTimes(1);
      expect(FakeAudioContext.instances[0]?.closed).toBe(true);
    } finally {
      FakeAudioContext.prototype.resume = origResume;
    }
  });

  it('resume() 挂起期并发重入 start() 会关闭旧 AudioContext 与旧轨道不泄漏', async () => {
    const first = makeFakeStream();
    const second = makeFakeStream();
    mockGetUserMedia.mockResolvedValueOnce(first.stream).mockResolvedValueOnce(second.stream);
    let resolveFirstResume!: () => void;
    let resumeCalls = 0;
    const origResume = FakeAudioContext.prototype.resume;
    FakeAudioContext.prototype.resume = () => {
      resumeCalls += 1;
      if (resumeCalls === 1) {
        return new Promise<void>((resolve) => { resolveFirstResume = resolve; });
      }
      return Promise.resolve();
    };

    try {
      const capture = new AudioCapture();
      const p1 = capture.start({ onChunk: vi.fn() });
      await Promise.resolve();
      const p2 = capture.start({ onChunk: vi.fn() });
      await p2;
      resolveFirstResume();
      await p1;

      expect(first.stopTrack).toHaveBeenCalledTimes(1);
      expect(FakeAudioContext.instances[0]?.closed).toBe(true);
      expect(second.stopTrack).not.toHaveBeenCalled();
      capture.stop();
      expect(second.stopTrack).toHaveBeenCalledTimes(1);
    } finally {
      FakeAudioContext.prototype.resume = origResume;
    }
  });

  it('stop() 尾包 onChunk 内重入 stop() 不会双发尾包或栈溢出', async () => {
    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const capture = new AudioCapture();
    const onChunk = vi.fn(() => {
      capture.stop();
    });
    await capture.start({ onChunk });
    // 注入尾包样本
    (capture as unknown as { pendingSamples: number[] }).pendingSamples = [100, 200, 300];
    capture.stop();
    expect(onChunk).toHaveBeenCalledTimes(1);
  });
});

describe('TencentAsrClient · 严格握手与竞态防护', () => {
  it('onopen 与无 code 首帧不触发就绪与采音；握手前 stop() 阻止迟到 code=0 启动采集', async () => {
    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const client = new TencentAsrClient();
    const onReady = vi.fn();
    const onStopped = vi.fn();

    const startPromise = client.start('s-1', { onReady, onStopped });
    await Promise.resolve();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    expect(onReady).not.toHaveBeenCalled();
    expect(mockGetUserMedia).not.toHaveBeenCalled();

    ws.triggerMessage({ message: 'not-an-ack' });
    expect(onReady).not.toHaveBeenCalled();
    expect(mockGetUserMedia).not.toHaveBeenCalled();

    client.stop();
    ws.triggerMessage({ code: 0, message: 'success' });
    expect(ws.closed).toBe(true);
    expect(onReady).not.toHaveBeenCalled();
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    expect(onStopped).toHaveBeenCalledTimes(1);
    await expect(startPromise).resolves.toBeUndefined();
  });

  it('拒绝字符串 code="0" 首帧，且连续 stop() 幂等只发送一次 end', async () => {
    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const client = new TencentAsrClient();
    const onReady = vi.fn();
    const startPromise = client.start('s-1', { onReady });
    await Promise.resolve();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerMessage({ code: '0', message: 'string-code' });
    expect(onReady).not.toHaveBeenCalled();

    ws.triggerMessage({ code: 0, message: 'ok' });
    await expect(startPromise).resolves.toBeUndefined();
    client.stop();
    client.stop();
    expect(ws.sent.filter((s) => typeof s === 'string' && s.includes('"end"'))).toHaveLength(1);
    client.abort();
  });

  it('等待签名 IPC 期间 stop() 后迟到 reject 应正常 resolve；建连后 error->close 仅派发一次 onError', async () => {
    let rejectSign!: (e: Error) => void;
    (window as unknown as { cyberslots: { sttGetTencentSignedUrl: ReturnType<typeof vi.fn> } }).cyberslots.sttGetTencentSignedUrl.mockImplementationOnce(
      () => new Promise((_res, rej) => { rejectSign = rej; }),
    );
    const client = new TencentAsrClient();
    const p1 = client.start('s-1', {});
    client.stop();
    rejectSign(new Error('late rpc err'));
    await expect(p1).resolves.toBeUndefined();

    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const onError = vi.fn();
    const p2 = client.start('s-2', { onError });
    await Promise.resolve();
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.triggerOpen();
    ws.triggerMessage('null');
    ws.triggerMessage({ code: 0 });
    await p2;
    ws.triggerError();
    ws.close(1006, 'drop');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('final=1 回调中重入 start() 不会被旧 onmessage 的 cleanup() 杀死', async () => {
    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const client = new TencentAsrClient();
    let restarted = false;
    const onFinal = vi.fn(() => {
      if (!restarted) {
        restarted = true;
        void client.start('s-2', {});
      }
    });
    const p1 = client.start('s-1', { onFinal });
    await Promise.resolve();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.triggerOpen();
    ws1.triggerMessage({ code: 0 });
    await p1;
    ws1.triggerMessage({ code: 0, result: { slice_type: 2, voice_text_str: '结束' }, final: 1 });
    await Promise.resolve();
    const ws2 = FakeWebSocket.instances[1]!;
    expect(ws1.closed).toBe(true);
    expect(ws2.closed).toBe(false);
    expect(onFinal).toHaveBeenCalledTimes(1);
    client.abort();
  });

  it('启动失败（业务错误帧）关闭 WebSocket 且不派发 onStopped', async () => {
    const client = new TencentAsrClient();
    const onStopped = vi.fn();
    const startPromise = client.start('s-1', { onStopped });
    await Promise.resolve();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerMessage({ code: 4001, message: 'bad signature' });

    await expect(startPromise).rejects.toThrow('bad signature');
    expect(ws.closed).toBe(true);
    expect(onStopped).not.toHaveBeenCalled();
  });
});

describe('VertexLiveClient · 严格 setupComplete 与同帧去重', () => {
  it('拒绝错误文本伪造的 setupComplete，并关闭 WebSocket 且不派发 onStopped', async () => {
    const client = new VertexLiveClient();
    const onReady = vi.fn();
    const onStopped = vi.fn();
    const startPromise = client.start('s-1', { onReady, onStopped });
    await Promise.resolve();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerMessage({ error: { message: 'missing setupComplete field', code: 400 } });

    await expect(startPromise).rejects.toThrow('setupComplete');
    expect(onReady).not.toHaveBeenCalled();
    expect(ws.closed).toBe(true);
    expect(onStopped).not.toHaveBeenCalled();
  });

  it('同帧同时携带 final 与相同 interim 时只派发 final（去重防双份）；握手前 stop 阻止采音', async () => {
    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const client = new VertexLiveClient();
    const onFinal = vi.fn();
    const onInterim = vi.fn();
    const startPromise = client.start('s-1', { onFinal, onInterim });
    await Promise.resolve();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerMessage({ setupComplete: {} });
    await startPromise;

    ws.triggerMessage({
      serverContent: {
        inputTranscription: { text: '你好世界。' },
        interimInputTranscription: { text: '你好世界' },
      },
    });
    expect(onFinal).toHaveBeenCalledWith('你好世界。');
    expect(onInterim).not.toHaveBeenCalled();

    client.abort();
    expect(ws.closed).toBe(true);
  });

  it('握手前 stop() 阻止迟到 setupComplete 触发 onReady 与采音', async () => {
    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const client = new VertexLiveClient();
    const onReady = vi.fn();
    const onStopped = vi.fn();
    const startPromise = client.start('s-1', { onReady, onStopped });
    await Promise.resolve();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    client.stop();
    ws.triggerMessage({ setupComplete: {} });

    expect(ws.closed).toBe(true);
    expect(onReady).not.toHaveBeenCalled();
    expect(mockGetUserMedia).not.toHaveBeenCalled();
    expect(onStopped).toHaveBeenCalledTimes(1);
    await expect(startPromise).resolves.toBeUndefined();
  });

  it('拒绝 setupComplete: false/null；取消后迟到 ws.onopen 不发 setup 也不误报 onError', async () => {
    const client = new VertexLiveClient();
    const onReady = vi.fn();
    const onError = vi.fn();
    const startPromise = client.start('s-1', { onReady, onError });
    await Promise.resolve();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerMessage({ setupComplete: false });
    ws.triggerMessage({ setupComplete: null });
    expect(onReady).not.toHaveBeenCalled();
    client.abort();
    await expect(startPromise).resolves.toBeUndefined();

    const sentBefore = ws.sent.length;
    ws.send = () => { throw new Error('closed socket'); };
    ws.triggerOpen();
    expect(ws.sent.length).toBe(sentBefore);
    expect(onError).not.toHaveBeenCalled();
  });

  it('同帧大小写/句内标点差异及陈旧前缀 interim 均被抑制', async () => {
    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const client = new VertexLiveClient();
    const onFinal = vi.fn();
    const onInterim = vi.fn();
    const startPromise = client.start('s-1', { onFinal, onInterim });
    await Promise.resolve();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerMessage({ setupComplete: {} });
    await startPromise;

    ws.triggerMessage({
      serverContent: {
        inputTranscription: { text: 'Hello, World!' },
        interimInputTranscription: { text: 'hello world' },
      },
    });
    ws.triggerMessage({
      serverContent: {
        inputTranscription: { text: '你好世界' },
        interimInputTranscription: { text: '你好' },
      },
    });
    expect(onFinal).toHaveBeenCalledTimes(2);
    expect(onInterim).not.toHaveBeenCalled();
    client.abort();
  });

  it('setupComplete 携带空 error:"" 不得误中止；onError 中重入 start() 不被旧 onclose 杀死', async () => {
    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const client = new VertexLiveClient();
    const onReady = vi.fn();
    let restarted = false;
    const onError = vi.fn(() => {
      if (!restarted) {
        restarted = true;
        void client.start('s-2', {});
      }
    });
    const p1 = client.start('s-1', { onReady, onError });
    await Promise.resolve();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.triggerOpen();
    ws1.triggerMessage({ setupComplete: {}, error: '' });
    await p1;
    expect(onReady).toHaveBeenCalledTimes(1);

    ws1.triggerMessage({ error: { message: 'quota', code: 429 } });
    await Promise.resolve();
    const ws2 = FakeWebSocket.instances[1]!;
    expect(ws1.closed).toBe(true);
    expect(ws2.closed).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    client.abort();
  });

  it('同帧 final+非冗余 interim 时，若 onFinal 中中止则不再派发陈旧 onInterim', async () => {
    const { stream } = makeFakeStream();
    mockGetUserMedia.mockResolvedValue(stream);
    const client = new VertexLiveClient();
    const onInterim = vi.fn();
    const onFinal = vi.fn(() => {
      client.abort();
    });
    const p = client.start('s-1', { onFinal, onInterim });
    await Promise.resolve();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerMessage({ setupComplete: {} });
    await p;
    ws.triggerMessage({
      serverContent: {
        inputTranscription: { text: '你好' },
        interimInputTranscription: { text: '下一句' },
      },
    });
    expect(onFinal).toHaveBeenCalledTimes(1);
    expect(onInterim).not.toHaveBeenCalled();
  });
});

describe('renderer/index.html CSP connect-src for desktop STT', () => {
  const matchCspWss = (sources: string[], host: string): boolean =>
    sources.some((src) => {
      if (!src.startsWith('wss://')) return false;
      const pattern = src.slice('wss://'.length);
      if (pattern.startsWith('*.')) {
        const suffix = pattern.slice(1); // '.googleapis.com'
        return host.endsWith(suffix) && host.length > suffix.length;
      }
      return host === pattern;
    });

  it('允许腾讯云 ASR 与全部 Vertex Live 区域 WSS，且保持最小授权', () => {
    const html = readFileSync(resolve(__dirname, '../../../index.html'), 'utf8');
    const cspMatch = html.match(/http-equiv="Content-Security-Policy"[^>]*content="([^"]+)"/i);
    expect(cspMatch).not.toBeNull();
    const connectSrc = cspMatch![1]!
      .split(';')
      .map((d) => d.trim())
      .find((d) => d.startsWith('connect-src '));
    expect(connectSrc).toBeDefined();
    const tokens = connectSrc!.split(/\s+/).slice(1);
    expect(tokens).toContain("'self'");
    expect(tokens).toContain('wss://asr.cloud.tencent.com');
    expect(tokens).toContain('wss://*.googleapis.com');
    for (const forbidden of ['*', 'https:', 'http:', 'wss:', 'ws:']) {
      expect(tokens).not.toContain(forbidden);
    }
    expect(matchCspWss(tokens, 'asr.cloud.tencent.com')).toBe(true);
    for (const loc of ['global', 'us', 'eu', 'us-central1']) {
      expect(matchCspWss(tokens, buildVertexLiveHost(loc))).toBe(true);
    }
    expect(matchCspWss(tokens, 'googleapis.com')).toBe(false);
    expect(matchCspWss(tokens, 'evil.example.com')).toBe(false);
  });
});
