import { afterEach, describe, expect, it, vi } from "vitest";

import { FakePage } from "./__fixtures__/fakePage";
import {
  gotoResolvingLostLifecycle,
  historyNavResolvingLostLifecycle,
  reloadResolvingLostLifecycle,
} from "./navProbe";

afterEach(() => {
  vi.useRealTimers();
});

function readyPage(url: string): FakePage {
  return new FakePage("network-idle", {
    url,
    evaluate: () => ({ href: url, rs: "complete", ageMs: 0 }),
  });
}

async function expectNoReadyStateEarlyReturn(
  page: FakePage,
  start: (setResolver: (resolve: () => void) => void) => Promise<void>,
): Promise<void> {
  vi.useFakeTimers();
  let resolveNavigation!: () => void;
  let settled = false;
  const pending = start((resolve) => { resolveNavigation = resolve; }).then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await vi.advanceTimersByTimeAsync(4_000);
  // 变异点：networkidle 被 readyState=complete 探针提前放行 → settled=true，本断言红。
  expect(settled).toBe(false);
  resolveNavigation();
  await pending;
  expect(settled).toBe(true);
}

describe("networkidle 不被 DOM readyState 冒充", () => {
  it("goto 等真实 Playwright networkidle settle", async () => {
    const page = readyPage("https://a.example/target");
    await expectNoReadyStateEarlyReturn(page, (setResolver) => {
      page.goto = vi.fn(() => new Promise<void>((r) => { setResolver(r); }));
      return gotoResolvingLostLifecycle(page as never, "https://a.example/target", 30_000, "networkidle");
    });
  });

  it("reload 等真实 Playwright networkidle settle", async () => {
    const page = readyPage("https://a.example/current");
    await expectNoReadyStateEarlyReturn(page, (setResolver) => {
      page.reload = vi.fn(() => new Promise<void>((r) => { setResolver(r); }));
      return reloadResolvingLostLifecycle(page as never, 30_000, "networkidle");
    });
  });

  it("history 等真实 Playwright networkidle settle", async () => {
    const page = readyPage("https://a.example/current");
    await expectNoReadyStateEarlyReturn(page, (setResolver) => {
      page.goBack = vi.fn(() => new Promise<null>((r) => { setResolver(() => r(null)); }));
      return historyNavResolvingLostLifecycle(page as never, "back", 30_000, "networkidle");
    });
  });
});
