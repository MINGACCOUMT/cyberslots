import { describe, expect, it, vi } from 'vitest';
import {
  arrayBufferToBase64,
  base64ToBytes,
  buildVertexAudioMessage,
  buildVertexAudioStreamEndMessage,
  buildVertexSetupMessage,
  downsampleTo16k,
  extractTranscript,
  extractVertexServerError,
  isVertexSetupComplete,
  summarizeAsrWsUrl,
  VoiceClientHolder,
  type VoiceClient,
} from './sttProtocol';

describe('shared/sttProtocol', () => {
  it('base64 往返编解码与 16k PCM 降采样保真', () => {
    const raw = new Int16Array([0, 16384, -16384, 32767, -32768]);
    const b64 = arrayBufferToBase64(raw.buffer);
    const decoded = base64ToBytes(b64);
    expect(Array.from(decoded)).toEqual(Array.from(new Uint8Array(raw.buffer)));

    const pcm48 = new Float32Array(48);
    pcm48.fill(0.5);
    const pcm16 = downsampleTo16k(pcm48, 48000);
    expect(pcm16.length).toBe(16);
    expect(pcm16[0]).toBeGreaterThan(16000);
  });

  it('summarizeAsrWsUrl 脱敏敏感参数且禁止查询参数覆盖 host/path', () => {
    const summary = summarizeAsrWsUrl(
      'wss://user:pass@asr.cloud.tencent.com/asr/v2/1250000000?host=evil&path=/x&secretid=AKID&auth=abc&signature=super-secret-sig#frag',
    );
    expect(summary.host).toBe('asr.cloud.tencent.com');
    expect(summary.path).toBe('/asr/v2/1250000000');
    expect(summary.secretid).toBe('<len=4>');
    expect(summary.auth).toBe('<len=3>');
    expect(summary.signature).toBe('<len=16>');
    const raw = JSON.stringify(summary);
    expect(raw).not.toContain('AKID');
    expect(raw).not.toContain('super-secret-sig');
    expect(raw).not.toContain('user:pass');
    expect(raw).not.toContain('frag');
    expect(raw).not.toContain('evil');
  });

  it('Vertex 报文组装与双命名格式响应解析一致', () => {
    expect(buildVertexSetupMessage('proj-1', 'global', { languageCodes: ['zh-CN'], customVocabulary: ['CyberSlots'] })).toEqual({
      setup: {
        model: 'projects/proj-1/locations/global/publishers/google/models/gemini-3.5-transcribe-live-preview',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: {
          language_codes: ['zh-CN'],
          custom_vocabulary: ['CyberSlots'],
        },
      },
    });
    expect(buildVertexAudioMessage('AAA=')).toEqual({
      realtime_input: { audio: { mime_type: 'audio/pcm;rate=16000', data: 'AAA=' } },
    });
    expect(buildVertexAudioStreamEndMessage()).toEqual({ realtime_input: { audioStreamEnd: true } });
    expect(extractTranscript({ server_content: { interim_input_transcription: { text: '你好' } } })).toEqual({
      interim: '你好',
    });
    expect(extractTranscript({ serverContent: { inputTranscription: { text: '你好世界' } } })).toEqual({
      final: '你好世界',
    });
    expect(extractVertexServerError(JSON.stringify({ error: { message: 'bad token', code: 401 } }))).toBe(
      'bad token; code=401',
    );
    expect(extractVertexServerError('{"\\u0065rror":{"message":"escaped","code":403}}')).toBe(
      'escaped; code=403',
    );
    expect(extractVertexServerError({ error: {} })).toBe('Unknown Vertex server error');
    expect(extractVertexServerError({ error: '' })).toBeNull();
    expect(extractVertexServerError({ error: '   ' })).toBeNull();
    expect(extractVertexServerError({ error: [] })).toBeNull();
    expect(extractVertexServerError({ error: null })).toBeNull();
    expect(extractVertexServerError({ error: false })).toBeNull();
    expect(extractVertexServerError('null')).toBeNull();
    expect(extractVertexServerError({ error: '', errorMessage: 'real' })).toBe('real');
    expect(isVertexSetupComplete({ setupComplete: {} })).toBe(true);
    expect(isVertexSetupComplete({ setup_complete: true })).toBe(true);
    expect(isVertexSetupComplete({ setupComplete: false })).toBe(false);
    expect(isVertexSetupComplete({ setupComplete: null })).toBe(false);
    expect(isVertexSetupComplete({ setupComplete: '' })).toBe(false);
    expect(isVertexSetupComplete({ setupComplete: 0 })).toBe(false);
    expect(isVertexSetupComplete({ setupComplete: [] })).toBe(false);
    expect(isVertexSetupComplete({ setupComplete: 'no' })).toBe(false);
    expect(isVertexSetupComplete({ other: {} })).toBe(false);
  });

  it('VoiceClientHolder 切换 provider 时中止旧实例并重建', () => {
    const abortA = vi.fn();
    const abortB = vi.fn();
    const created: string[] = [];
    const holder = new VoiceClientHolder((provider) => {
      created.push(provider);
      const client: VoiceClient = {
        start: async () => {},
        stop: () => {},
        abort: provider === 'tencent-asr' ? abortA : abortB,
      };
      return client;
    });

    const first = holder.acquire('tencent-asr');
    expect(holder.acquire('tencent-asr')).toBe(first);
    const second = holder.acquire('gemini-vertex');
    expect(second).not.toBe(first);
    expect(abortA).toHaveBeenCalledTimes(1);
    expect(created).toEqual(['tencent-asr', 'gemini-vertex']);
  });
});
