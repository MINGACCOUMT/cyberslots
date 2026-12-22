/**
 * Mock 工具的无页面早退与 unmatchedPolicy 回执（从 mockTools 拆出以守住分支预算）。
 */
import { L } from "../i18n";
import type { MockRouteBucket } from "./mockRouteSpec";
import { textResult, type PageToolResult } from "./toolResult";

export function mockPolicyReceipt(ref: MockRouteBucket): {
  policy: string;
  source: "explicit" | "implicit" | "default";
  message: string;
} {
  const policy = ref.mockUnmatchedPolicy ?? "passthrough";
  const source = ref.mockUnmatchedPolicyExplicit === true
    ? "explicit"
    : ref.mockUnmatchedPolicy
      ? "implicit"
      : "default";
  const message = source === "implicit"
    ? L(
        "未命中防护：隐式 block-writes（未命中写请求以 499 本地阻断）",
        "Unmatched guard: implicit block-writes (unmatched writes are blocked locally with 499)",
      )
    : L(`未命中防护：unmatchedPolicy=${policy}`, `Unmatched guard: unmatchedPolicy=${policy}`);
  return { policy, source, message };
}

/** 可早退的 mock 工具（不建页、不 ensure、不弹审批）：`list_mocks` / 空清除 / 未命中规则。 */
export function earlyMockToolResult(
  tool: string,
  ref: MockRouteBucket | undefined,
  args: Record<string, unknown>,
  listMockRoutes: (ref: MockRouteBucket | undefined) => PageToolResult,
): PageToolResult | undefined {
  if (tool === "list_mocks") return listMockRoutes(ref);
  const known = ref?.mockRoutes ?? [];
  if (tool === "clear_mocks") {
    if (args.ruleId && !known.some((entry) => entry.id === args.ruleId)) {
      return textResult(
        L(`未找到 Mock 规则：${String(args.ruleId)}`, `Mock rule not found: ${String(args.ruleId)}`),
        true,
      );
    }
    if (
      !args.ruleId &&
      known.length === 0 &&
      !ref?.mockUnmatchedPolicy &&
      ref?.mockUnmatchedPolicyExplicit !== true &&
      !ref?.mockRuntimes?.size &&
      !(ref?.droppedPageMockIds?.length) &&
      !(ref?.expiredPageMocks?.length) &&
      !(ref?.mockBlockedRequests?.length) &&
      !(ref?.mockMethodMismatches?.length) &&
      !ref?.mockUnmatchedPassthroughCount
    ) {
      return textResult(L("已清除 0 个 Mock 规则", "Cleared 0 mock rules"));
    }
    return undefined;
  }
  if (
    tool === "set_mock_enabled" &&
    !known.some((entry) => entry.id === args.ruleId && (entry.scope === "session" || !entry.page.isClosed()))
  ) {
    return textResult(
      L(`未找到 Mock 规则：${String(args.ruleId ?? "")}`, `Mock rule not found: ${String(args.ruleId ?? "")}`),
      true,
    );
  }
  return undefined;
}
