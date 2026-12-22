import { describe, expect, it } from "vitest";

import { runGetCapabilitiesTool } from "./capabilitiesTool";
import type { BuiltinBrowserHostLike } from "./hostTypes";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

describe("get_capabilities 策略预检", () => {
  it("在执行前返回配额、审批通道与 unattended 行为（变异点：删动作策略/配额 → 红）", () => {
    const host = {
      mode: "builtin",
      agentTabs: true,
      agentTabQuota: () => ({ current: 3, limit: 20, remaining: 17, agentCount: 2, userCount: 1 }),
      agentDownloadSnapshot: async () => [],
      agentDownloadVerify: async () => ({ ok: false as const, id: "d", reason: "not-found" as const }),
    } as unknown as BuiltinBrowserHostLike;
    const result = runGetCapabilitiesTool({
      sessionId: "s1",
      host,
      browserUse: {
        agentTabs: true,
        devtoolsReadPolicy: "ask",
        devtoolsWhitelist: ["localhost"],
        navWhitelist: ["localhost"],
      },
      permissionMode: "default",
      approvalChannelAvailable: false,
    });
    const payload = JSON.parse(textOf(result));
    expect(payload).toMatchObject({
      hostMode: "builtin",
      multiTab: true,
      approvalChannelAvailable: false,
      tabQuota: { remaining: 17, limit: 20 },
      capabilities: { downloads: true, networkResponseBody: true },
    });
    expect(payload.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "readResponseBody", unattendedResult: "POLICY_DENIED" }),
      expect.objectContaining({ action: "fillSensitiveField", unattendedResult: "POLICY_DENIED" }),
      expect.objectContaining({ action: "downloadVerify", unattendedResult: "allowed" }),
    ]));
  });
});
