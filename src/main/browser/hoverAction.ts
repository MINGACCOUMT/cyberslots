/**
 * hover 动作叶子：真实 mouse.move + hover-intent 等待 + 顶层 CSS 命中证据。
 */
import type { Page } from "playwright-core";

import { L } from "../i18n";
import { sleep } from "../util/async";
import { hoverInFrames, resolveSelectorPointInFrames } from "./frameTools";
import { formatClickHitEcho, probePointHit, probeTopLevelCssViewport } from "./hitTestProbe";
import type { PageRef } from "./pageRef";

export interface HoverActionHost {
  rectByUid: (
    ref: PageRef,
    page: Page,
    uid: number,
  ) => Promise<{ x: number; y: number; width: number; height: number } | undefined>;
  pointerCoords: (ref: PageRef, args: Record<string, unknown>) => { x: number; y: number };
  isBackgroundAgentPage: (sessionId: string, ref: PageRef, page: Page) => boolean;
}

export interface HoverActionResult {
  error?: string;
  hitEcho?: string;
}

export async function runHoverAction(
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  h: HoverActionHost,
): Promise<HoverActionResult> {
  const uid = typeof args.uid === "number" ? args.uid : undefined;
  const selector = typeof args.selector === "string" && args.selector ? args.selector : undefined;
  const offsetX = typeof args.offsetX === "number" ? args.offsetX : undefined;
  const offsetY = typeof args.offsetY === "number" ? args.offsetY : undefined;
  const waitMs =
    typeof args.waitMs === "number" && Number.isFinite(args.waitMs)
      ? Math.max(0, Math.min(5000, Math.round(args.waitMs)))
      : 120;
  let hoverPoint: { x: number; y: number } | undefined;
  const sourceSpace: "shot" | "css" = uid !== undefined || selector ? "css" : (args.space === "css" ? "css" : "shot");
  const validatePoint = async (x: number, y: number): Promise<string | undefined> => {
    const viewport = await probeTopLevelCssViewport(page);
    if (!viewport || viewport.width <= 0 || viewport.height <= 0) {
      return JSON.stringify({ ok: false, errorCode: "ZERO_VIEWPORT", viewport: viewport ?? null });
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) {
      return JSON.stringify({ ok: false, errorCode: "INVALID_HOVER_COORDINATES", reason: "outside-viewport", cssPoint: { x, y }, viewport });
    }
    return undefined;
  };
  const moveTo = async (x: number, y: number): Promise<string | undefined> => {
    const invalid = await validatePoint(x, y);
    if (invalid) return invalid;
    hoverPoint = { x, y };
    await page.mouse.move(x, y);
    return undefined;
  };

  if (uid !== undefined) {
    const rect = await h.rectByUid(ref, page, uid);
    if (!rect) {
      return {
        error: L(
          `uid=${uid} 元素已失效，请重新调用 snapshot`,
          `Element uid=${uid} is stale; call snapshot again`,
        ),
      };
    }
    if (rect.width <= 0 || rect.height <= 0) {
      return { error: JSON.stringify({ ok: false, errorCode: "ZERO_SIZE", uid, rect }) };
    }
    const moveError = await moveTo(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (moveError) return { error: moveError };
  } else if (selector && (offsetX !== undefined || offsetY !== undefined)) {
    const pt = await resolveSelectorPointInFrames(page, selector, offsetX, offsetY);
    if (!pt) {
      return {
        error: L(
          `未找到选择器元素或元素无坐标：${selector}`,
          `Element not found or has no bounding box: ${selector}`,
        ),
      };
    }
    if ("error" in pt) return { error: `${selector}: ${pt.error}` };
    const moveError = await moveTo(pt.x, pt.y);
    if (moveError) return { error: moveError };
  } else if (selector) {
    const pt = await resolveSelectorPointInFrames(page, selector);
    if (pt && !("error" in pt)) {
      const invalid = await validatePoint(pt.x, pt.y);
      if (invalid) return { error: invalid };
      hoverPoint = { x: pt.x, y: pt.y };
    }
    await hoverInFrames(page, selector, {
      timeout: 10_000,
      force: h.isBackgroundAgentPage(sessionId, ref, page),
    });
  } else {
    const point = h.pointerCoords(ref, args);
    const moveError = await moveTo(point.x, point.y);
    if (moveError) return { error: moveError };
  }
  if (waitMs > 0) await sleep(waitMs);
  const hitEcho = hoverPoint
    ? formatClickHitEcho(await probePointHit(page, hoverPoint.x, hoverPoint.y), hoverPoint.x, hoverPoint.y, sourceSpace, "hover")
    : "";
  return { hitEcho };
}
