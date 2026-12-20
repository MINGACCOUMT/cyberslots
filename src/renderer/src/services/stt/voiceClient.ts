/**
 * voiceClient.ts — 桌面端语音识别客户端工厂（provider 键控持有器复用 @shared/sttProtocol）。
 */

import type { STTProviderType } from '@shared/stt';
import { VoiceClientHolder, type VoiceClient } from '@shared/sttProtocol';
import { TencentAsrClient } from './TencentAsrClient';
import { VertexLiveClient } from './VertexLiveClient';

export { resolveLiveOptions, type VoiceClient, type VoiceClientCallbacks } from '@shared/sttProtocol';

export function createDesktopVoiceClient(provider: STTProviderType | undefined): VoiceClient {
  if (provider === 'gemini-vertex') return new VertexLiveClient();
  return new TencentAsrClient();
}

export function createDesktopVoiceClientHolder(): VoiceClientHolder {
  return new VoiceClientHolder(createDesktopVoiceClient);
}
