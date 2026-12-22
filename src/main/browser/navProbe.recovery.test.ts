import { describe, expect, it, vi } from "vitest";

import { FakePage } from "./__fixtures__/fakePage";
import { runNavOrReloadAction, type NavOrReloadHost } from "./navProbe";

function hostFor(page: FakePage, recoveryUrl?: string): NavOrReloadHost {
  return {
    pageId: "p-recovery-1",
    scopedRun: (fn) => fn(),
    withEnhancements: (_marker, action) => action(),
    settleDomQuiet: async () => undefined,
    applyBuiltinBackgroundViewport: () => undefined,
    pinnedViewport: undefined,
    setPageViewport: async () => undefined,
    refreshPageInfo: async () => undefined,
    getPageTitle: () => page.tag,
    outcomeSuffix: () => "",
    getCdp: async () => {
      throw new Error("CDP not needed by recovery test");
    },
    getDroppedMocks: () => [],
    clearSnapshotCaches: () => undefined,
    ...(recoveryUrl ? { recoveryUrl } : {}),
  };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

describe("chrome-error 页面恢复导航", () => {
  it("reload 在错误页重试原目标而不是刷新 chrome-error（变异点：忽略 recoveryUrl 直接 reload → goto/回执断言红）", async () => {
    const page = new FakePage("recover", {
      url: "chrome-error://chromewebdata/",
      goto: "navigate",
    });
    const reload = vi.fn(async () => undefined);
    page.reload = reload;

    const result = await runNavOrReloadAction(
      hostFor(page, "https://localhost:9531/app/icons"),
      page as never,
      { kind: "reload", ignoreCache: false, timeoutMs: 1_000, waitUntil: "commit" },
    );

    expect(result.isError).toBeUndefined();
    expect(page.gotoCalls).toEqual(["https://localhost:9531/app/icons"]);
    expect(reload).not.toHaveBeenCalled();
    expect(textOf(result)).toContain("recoveredFromErrorPage=true");
  });

  it("无恢复地址时如实返回可恢复的 DEGRADED_PAGE 与下一步提示（变异点：删 hint/recoverable → 红）", async () => {
    const page = new FakePage("degraded", { url: "chrome-error://chromewebdata/" });
    page.reload = vi.fn(async () => undefined);

    const result = await runNavOrReloadAction(
      hostFor(page),
      page as never,
      { kind: "reload", ignoreCache: false, timeoutMs: 1_000, waitUntil: "commit" },
    );

    expect(result.isError).toBe(true);
    const payload = JSON.parse(textOf(result)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      errorCode: "DEGRADED_PAGE",
      degraded: true,
      recoverable: true,
      statePreserved: false,
    });
    expect(payload.hint).toContain("navigate_page");
  });
});
