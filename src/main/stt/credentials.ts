/**
 * credentials.ts — 桌面端与手机端 RPC 共用的 STT 凭据签发入口。
 *
 * 私钥（Vertex privateKey）与密钥（Tencent secretKey）恒留主进程，
 * 对外仅返回短期 access_token 或 HMAC-SHA1 预签名 WebSocket URL。
 */

import { GEMINI_TRANSCRIBE_LIVE_MODEL, type STTSettings } from '@shared/stt';
import { L } from '../i18n';
import { log } from '../log/logger';
import { buildTencentAsrWsUrl, generateTencentVoiceId } from './tencent/TencentAsrAuth';
import { issueVertexClientToken } from './vertex/VertexAuth';

export interface TencentSignedUrlResult {
  wsUrl: string;
  voiceId: string;
}

export interface VertexTokenIssueResult {
  accessToken: string;
  expiresInSec: number;
  projectId: string;
  location: string;
  model: string;
}

/** 签发腾讯云 ASR 实时识别预签名 URL（纯计算，不访问网络）。 */
export function issueTencentAsrSignedUrl(
  creds: STTSettings['tencentAsr'],
  logScope: string,
): TencentSignedUrlResult {
  if (!creds?.secretId || !creds?.secretKey || !creds.appId?.trim()) {
    log.warn(logScope, 'STT 签名被拒：腾讯云配置不完整', {
      hasSecretId: !!creds?.secretId,
      hasSecretKey: !!creds?.secretKey,
      hasAppId: !!creds?.appId?.trim(),
    });
    throw new Error(
      L(
        'stt_tencent_url_failed: 未完整配置腾讯云 ASR SecretId / SecretKey / APPID（均为必填，APPID 在腾讯云控制台「账号信息」页获取）',
        'stt_tencent_url_failed: Tencent Cloud ASR SecretId, SecretKey, and APPID are all required (find APPID under Account Info in the Tencent Cloud Console)',
      ),
    );
  }
  try {
    const voiceId = generateTencentVoiceId();
    const wsUrl = buildTencentAsrWsUrl(creds, voiceId);
    log.info(logScope, 'STT 腾讯云预签名 URL 已签发', {
      voiceId,
      secretIdPrefix: creds.secretId.slice(0, 8),
      appId: creds.appId.trim(),
      engineModelType: creds.engineModelType ?? '16k_zh',
    });
    return { wsUrl, voiceId };
  } catch (err) {
    log.error(logScope, 'STT getTencentSignedUrl failed', {}, err);
    throw new Error(`stt_tencent_url_failed: ${(err as Error).message}`);
  }
}

/** 签发 Vertex Gemini Live 短期 access_token（1 小时有效，永不返回私钥）。 */
export async function issueVertexLiveToken(
  creds: STTSettings['vertex'],
  logScope: string,
): Promise<VertexTokenIssueResult> {
  if (!creds?.projectId || !creds?.clientEmail || !creds?.privateKey) {
    log.warn(logScope, 'STT Vertex token 被拒：配置不完整', {
      hasProjectId: !!creds?.projectId,
      hasClientEmail: !!creds?.clientEmail,
      hasPrivateKey: !!creds?.privateKey,
    });
    throw new Error(
      L(
        'stt_vertex_token_failed: 未完整配置 Vertex AI 服务账号（需 projectId / clientEmail / privateKey，可从 GCP 控制台导出的 Service Account JSON 导入）',
        'stt_vertex_token_failed: Vertex AI service account is not fully configured (requires projectId, clientEmail, and privateKey from a GCP Service Account JSON)',
      ),
    );
  }
  try {
    const issued = await issueVertexClientToken(creds);
    log.info(logScope, 'STT Vertex access_token 已签发', {
      projectId: issued.projectId,
      location: issued.location,
      clientEmail: creds.clientEmail,
      tokenLength: issued.accessToken.length,
    });
    return { ...issued, model: GEMINI_TRANSCRIBE_LIVE_MODEL };
  } catch (err) {
    log.error(logScope, 'STT getVertexToken failed', {}, err);
    throw new Error(`stt_vertex_token_failed: ${(err as Error).message}`);
  }
}
