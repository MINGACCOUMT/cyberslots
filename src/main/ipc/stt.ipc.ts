/**
 * Desktop STT (voice input) IPC domain registration.
 *
 * 桌面渲染层凭短期令牌 / 预签名 URL 直连服务商 WebSocket，音频与私钥均不跨 IPC。
 */

import { systemPreferences } from 'electron';
import { IPC } from '@shared/ipc';
import { isDesktopVoiceEnabled } from '@shared/stt';
import { L } from '../i18n';
import { issueTencentAsrSignedUrl, issueVertexLiveToken } from '../stt/credentials';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

const SCOPE = 'stt.ipc';

async function ensureDesktopVoiceReady(ctx: IpcRegisterContext): Promise<void> {
  const assertEnabled = (): void => {
    if (!isDesktopVoiceEnabled(ctx.settings.get().stt)) {
      throw new Error(
        L(
          '桌面端语音输入尚未开启，请在设置 → 工具 → 语音输入中启用',
          'Desktop voice input is disabled; enable it under Settings -> Tools -> Voice Input',
        ),
      );
    }
  };
  assertEnabled();
  if (process.platform === 'darwin' && typeof systemPreferences?.askForMediaAccess === 'function') {
    const granted = await systemPreferences.askForMediaAccess('microphone');
    if (!granted) {
      throw new Error(
        L(
          '未获得麦克风权限，请在系统设置 → 隐私与安全性 → 麦克风中允许 CyberSlots',
          'Microphone permission denied; allow CyberSlots in System Settings -> Privacy & Security -> Microphone',
        ),
      );
    }
    // 权限弹窗等待期间用户可能已在设置页关闭开关，签发前二次校验。
    assertEnabled();
  }
}

export function registerSttIpc(ctx: IpcRegisterContext): void {
  handle(IPC.sttGetTencentSignedUrl, async () => {
    await ensureDesktopVoiceReady(ctx);
    return issueTencentAsrSignedUrl(ctx.settings.get().stt?.tencentAsr, SCOPE);
  });
  handle(IPC.sttGetVertexToken, async () => {
    await ensureDesktopVoiceReady(ctx);
    const token = await issueVertexLiveToken(ctx.settings.get().stt?.vertex, SCOPE);
    // OAuth2 交换期间用户可能已关闭开关，返回短期令牌前再复核一次。
    if (!isDesktopVoiceEnabled(ctx.settings.get().stt)) {
      throw new Error(
        L(
          '桌面端语音输入尚未开启，请在设置 → 工具 → 语音输入中启用',
          'Desktop voice input is disabled; enable it under Settings -> Tools -> Voice Input',
        ),
      );
    }
    return token;
  });
}
