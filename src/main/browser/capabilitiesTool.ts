/**
 * get_capabilities —— 在执行前暴露当前宿主、配额与审批策略，避免到调用时才发现硬阻断。
 */
import type { PermissionMode } from "@shared/types";
import { isBuiltinHost, type BrowserHostLike } from "./hostTypes";
import type { BrowserToolDef } from "./policyCoreSchemas";
import { textResult, type PageToolResult } from "./toolResult";

export const GET_CAPABILITIES_TOOL_DEF: BrowserToolDef = {
  name: "get_capabilities",
  tier: "read",
  description: "Preflight host, quota, permissions, and gated actions.",
  inputSchema: { type: "object", properties: {} },
};

export interface CapabilitiesToolInput {
  sessionId: string;
  host: BrowserHostLike;
  browserUse: {
    agentTabs?: boolean;
    devtoolsReadPolicy?: "off" | "ask" | "session";
    devtoolsWhitelist?: string[];
    navWhitelist?: string[];
  };
  permissionMode?: PermissionMode;
  planMode?: boolean;
  appTakeover?: boolean;
  approvalChannelAvailable: boolean;
}

export function runGetCapabilitiesTool(input: CapabilitiesToolInput): PageToolResult {
  const { host, browserUse } = input;
  const builtin = isBuiltinHost(host);
  const devtoolsEnabled = browserUse.devtoolsReadPolicy !== "off";
  const downloadsAvailable = builtin && typeof host.agentDownloadSnapshot === "function" && typeof host.agentDownloadVerify === "function";
  return textResult(JSON.stringify({
    ok: true,
    hostMode: host.mode,
    multiTab: builtin ? browserUse.agentTabs === true : input.appTakeover !== true,
    permissionMode: input.permissionMode ?? "default",
    planMode: input.planMode === true,
    approvalChannelAvailable: input.approvalChannelAvailable,
    devtoolsReadPolicy: browserUse.devtoolsReadPolicy ?? "ask",
    devtoolsWhitelist: browserUse.devtoolsWhitelist ?? [],
    navWhitelist: browserUse.navWhitelist ?? [],
    tabQuota: builtin ? (host.agentTabQuota?.(input.sessionId) ?? null) : null,
    capabilities: {
      networkMetadata: devtoolsEnabled,
      networkResponseShape: devtoolsEnabled,
      networkResponseBody: devtoolsEnabled,
      downloads: downloadsAvailable,
      historyInitScript: true,
      pageIdDirectTarget: true,
      sessionCertificateTrust: builtin,
    },
    actions: [
      {
        action: "readResponseBody",
        available: devtoolsEnabled,
        policy: "approval, session grant, or devtoolsWhitelist",
        unattendedResult: "POLICY_DENIED",
        fallback: "get_network({ includeBody: false, includeShape: true })",
      },
      {
        action: "fillSensitiveField",
        available: true,
        policy: "per-call approval, including auto/yolo",
        unattendedResult: "POLICY_DENIED",
      },
      {
        action: "downloadVerify",
        available: downloadsAvailable,
        policy: "read-only, current agent tabs only; no absolute path",
        unattendedResult: downloadsAvailable ? "allowed" : "CAPABILITY_UNSUPPORTED",
      },
      {
        action: "trustCertificate",
        available: builtin,
        policy: "per-call approval; current agent tab + exact https origin + exact fingerprint; never global/persistent",
        unattendedResult: builtin ? "POLICY_DENIED" : "CAPABILITY_UNSUPPORTED",
      },
    ],
  }));
}
