import { describe, expect, it, vi } from "vitest";
import type { CDPSession, Frame, Page } from "playwright-core";

import { fillBrowserSelector, fillBrowserUid } from "./browserDomTools";
import { FakePage } from "./__fixtures__/fakePage";
import type { PageRef } from "./pageRef";
import { trySelectCustomDropdown } from "./fillTrusted";

type FakeEl = Record<string, any>;

function makeEl(spec: {
  tagName: string;
  id?: string;
  className?: string;
  value?: string;
  textContent?: string;
  rect: { left: number; top: number; width: number; height: number };
  attrs?: Record<string, string>;
}): FakeEl {
  const attrs = new Map<string, string>(Object.entries(spec.attrs ?? {}));
  const el: FakeEl = {
    nodeType: 1,
    tagName: spec.tagName,
    id: spec.id ?? "",
    className: spec.className ?? "",
    isConnected: true,
    isContentEditable: false,
    disabled: false,
    readOnly: false,
    value: spec.value ?? "",
    textContent: spec.textContent ?? "",
    parentElement: null,
    hasAttribute: (key: string) => attrs.has(key),
    getAttribute: (key: string) => attrs.get(key) ?? null,
    setAttribute: (key: string, value: string) => attrs.set(key, value),
    getBoundingClientRect: () => ({
      ...spec.rect,
      right: spec.rect.left + spec.rect.width,
      bottom: spec.rect.top + spec.rect.height,
    }),
    scrollIntoView: vi.fn(),
    closest: (selector: string) => {
      for (const token of selector.split(",").map((part) => part.trim())) {
        if (token.startsWith(".") && String(el.className).split(/\s+/).includes(token.slice(1))) return el;
        if (token === '[role="combobox"]' && attrs.get("role") === "combobox") return el;
        if ((token === "[aria-controls]" || token === "[aria-owns]") && attrs.has(token.slice(1, -1))) return el;
      }
      return null;
    },
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: (other: unknown) => other === el,
  };
  return el;
}

function makeDropdown(options: { filterable?: boolean; topOffset?: { x: number; y: number } } = {}) {
  const offset = options.topOffset ?? { x: 0, y: 0 };
  const owner = makeEl({
    tagName: "DIV",
    id: "city-select",
    className: "el-select",
    textContent: "Pick city",
    rect: { left: 10, top: 10, width: 80, height: 30 },
    attrs: { "aria-controls": "city-menu", role: "combobox" },
  });
  const input = makeEl({
    tagName: "INPUT",
    className: "el-select__input",
    value: "old",
    rect: { left: 15, top: 15, width: 60, height: 20 },
  });
  const other = makeEl({
    tagName: "LI",
    className: "el-select-dropdown__item",
    textContent: "Other",
    rect: { left: 10, top: 50, width: 80, height: 24 },
  });
  const popup = makeEl({
    tagName: "DIV",
    id: "city-menu",
    className: "el-select-dropdown",
    rect: { left: 10, top: 45, width: 100, height: 60 },
  });
  let items: FakeEl[] = options.filterable ? [other] : [];
  owner.querySelectorAll = (selector: string) =>
    options.filterable && selector.includes("input") ? [input] : [];
  owner.querySelector = (selector: string) => selector.includes("input") && options.filterable ? input : null;
  popup.querySelectorAll = (selector: string) =>
    selector.includes("input") || selector.includes("textarea") || selector.includes("contenteditable") ? [] : items;

  const doc: FakeEl = {
    body: makeEl({ tagName: "BODY", rect: { left: 0, top: 0, width: 800, height: 600 } }),
    activeElement: null,
    getElementById: (id: string) => id === "city-menu" ? popup : null,
    querySelectorAll: (selector: string) => selector.includes(".el-select-dropdown") && !selector.includes("__item") ? [popup] : items,
    elementFromPoint: (x: number, y: number) => {
      if (x >= 10 && x <= 90 && y >= 10 && y <= 40) return owner;
      const hit = items.find((item) => {
        const rect = item.getBoundingClientRect();
        return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      });
      return hit ?? null;
    },
  };
  const evalScript = (source: unknown) => new Function(
    "document",
    "getComputedStyle",
    `return (${String(source)});`,
  )(doc, () => ({ display: "block", visibility: "visible" }));
  const clicks: Array<{ x: number; y: number }> = [];
  const pressed: string[] = [];
  const typed: string[] = [];
  const inserted: string[] = [];
  let onType: ((value: string) => void) | undefined;
  let onOptionClick: (() => void) | undefined;
  const mouse = {
    move: vi.fn(async () => undefined),
    click: vi.fn(async (x: number, y: number) => {
      clicks.push({ x, y });
      if (y >= 50 + offset.y) onOptionClick?.();
    }),
  };
  const keyboard = {
    press: vi.fn(async (key: string) => { pressed.push(key); }),
    type: vi.fn(async (value: string) => {
      typed.push(value);
      input.value = value;
      onType?.(value);
    }),
    insertText: vi.fn(async (value: string) => {
      inserted.push(value);
      input.value += value;
      onType?.(input.value);
    }),
  };
  const ownerPage = { mouse, keyboard, evaluate: async (source: unknown) => evalScript(source) } as unknown as Page;
  return {
    owner,
    input,
    other,
    doc,
    evalScript,
    clicks,
    pressed,
    typed,
    inserted,
    mouse,
    keyboard,
    ownerPage,
    setItems: (next: FakeEl[]) => { items = next; },
    getItems: () => items,
    onType: (fn: (value: string) => void) => { onType = fn; },
    onOptionClick: (fn: () => void) => { onOptionClick = fn; },
  };
}

describe("fillTrusted LOC-04/07", () => {
  it("filterable remote select 清空并逐字键入，等待候选刷新后选择；no-match 与 candidates-not-loaded 分流", async () => {
    // 变异点：删掉过滤输入的 click/Ctrl+A/Backspace/type，或不等待候选签名变化 → 首个成功路径与 typed 断言红。
    const remote = makeDropdown({ filterable: true });
    const beijing = makeEl({
      tagName: "LI",
      className: "el-select-dropdown__item",
      textContent: " Beijing ",
      rect: { left: 10, top: 50, width: 80, height: 24 },
    });
    remote.onType(() => remote.setItems([beijing]));
    remote.onOptionClick(() => { remote.owner.textContent = "Beijing"; });
    const selected = await trySelectCustomDropdown(remote.ownerPage, { x: 50, y: 25 }, "Beijing");
    expect(selected).toEqual({ ok: true, selectedText: "Beijing" });
    expect(remote.pressed).toEqual(expect.arrayContaining(["Control+A", "Backspace"]));
    expect(remote.typed).toEqual(["Beijing"]);
    expect(remote.clicks).toHaveLength(3); // trigger -> filter input -> option

    // 本地过滤后唯一精确项签名不变也是合法当前候选，不得误报未加载。
    const stable = makeDropdown({ filterable: true });
    const stableExact = makeEl({
      tagName: "LI",
      className: "el-select-dropdown__item",
      textContent: "Stable",
      rect: { left: 10, top: 50, width: 80, height: 24 },
    });
    stable.setItems([stableExact]);
    stable.onType(() => stable.setItems([stableExact]));
    stable.onOptionClick(() => { stable.owner.textContent = "Stable"; });
    const stableResult = await trySelectCustomDropdown(stable.ownerPage, { x: 50, y: 25 }, "Stable");
    expect(stableResult).toEqual({ ok: true, selectedText: "Stable" });
    expect(stable.clicks).toHaveLength(3);

    // 变异点：把有候选但无匹配统一报 candidates-not-loaded → NO_MATCH 断言红；跳过精确/规范化匹配会误点 Other。
    const noMatch = makeDropdown({ filterable: true });
    const stillOther = makeEl({
      tagName: "LI",
      className: "el-select-dropdown__item",
      textContent: "StillOther",
      rect: { left: 10, top: 50, width: 80, height: 24 },
    });
    noMatch.setItems([stillOther]); // 非空且签名不变但没有目标：必须 NO_MATCH，不是未加载。
    noMatch.onType(() => noMatch.setItems([stillOther]));
    const missed = await trySelectCustomDropdown(noMatch.ownerPage, { x: 50, y: 25 }, "Missing");
    expect(missed.ok).toBe(false);
    if (!missed.ok) expect(missed.error).toContain("NO_MATCH");
    expect(noMatch.clicks).toHaveLength(2);

    // 变异点：把空候选当 no-match，或等待超时后仍点击旧节点 → CANDIDATES_NOT_LOADED/零选项点击断言红。
    const loading = makeDropdown({ filterable: true });
    const staleRemote = makeEl({
      tagName: "LI",
      className: "el-select-dropdown__item",
      textContent: "Remote",
      rect: { left: 10, top: 50, width: 80, height: 24 },
    });
    loading.setItems([staleRemote]);
    loading.onType(() => loading.setItems([])); // 签名不变且当前无候选：才允许判 candidates-not-loaded。
    const notLoaded = await trySelectCustomDropdown(loading.ownerPage, { x: 50, y: 25 }, "Remote");
    expect(notLoaded.ok).toBe(false);
    if (!notLoaded.ok) expect(notLoaded.error).toContain("CANDIDATES_NOT_LOADED");
    expect(loading.clicks).toHaveLength(2);
  });

  it("同源 iframe 鼠标用顶层 CSS、选项探针用 frame-local；跨源无法证明安全时零点击", async () => {
    // 普通已渲染下拉（无过滤输入）回归：坐标换算不得让既有路径退化。
    const frameDom = makeDropdown({ topOffset: { x: 100, y: 100 } });
    const beijing = makeEl({
      tagName: "LI",
      className: "el-select-dropdown__item",
      textContent: "Beijing",
      rect: { left: 10, top: 50, width: 80, height: 24 },
    });
    frameDom.setItems([beijing]);
    frameDom.onOptionClick(() => { frameDom.owner.textContent = "Beijing"; });

    const topWindow: FakeEl = { parent: null, getComputedStyle: () => ({}) };
    topWindow.parent = topWindow;
    const iframeElement = {
      getBoundingClientRect: () => ({ left: 100, top: 100 }),
    };
    const frameWindow: FakeEl = { parent: topWindow, frameElement: iframeElement };
    frameDom.owner.ownerDocument = { defaultView: frameWindow };
    const frame = {
      $eval: async (_selector: string, fn: (el: unknown, arg: unknown) => unknown, arg: unknown) => fn(frameDom.owner, arg),
      evaluate: async (source: unknown) => frameDom.evalScript(source),
      page: () => frameDom.ownerPage,
      isDetached: () => false,
    } as unknown as Frame;

    // 变异点：把 triggerPoint 顶层坐标直接传给 frame.evaluate，或把 option local 坐标直接交给 mouse.click → 坐标断言红。
    const err = await fillBrowserSelector(frame, ".el-select", "Beijing");
    expect(err).toBeUndefined();
    expect(frameDom.clicks).toEqual([
      { x: 150, y: 125 },
      { x: 150, y: 162 },
    ]);

    // 变异点：跨源 frameElement 不可读时仍拿 ox=0/oy=0 静默点击 → 明确错误与零点击断言红。
    frameWindow.frameElement = null;
    frameDom.clicks.length = 0;
    const crossOrigin = await fillBrowserSelector(frame, ".el-select", "Beijing");
    expect(crossOrigin).toContain("CROSS_ORIGIN_FRAME_COORDINATES_UNAVAILABLE");
    expect(frameDom.clicks).toHaveLength(0);
  });

  it("UID 特殊填值探针后子帧消失或几何缺失，必须失败关闭且零点击", async () => {
    for (const mode of ["missing-frame", "missing-owner", "missing-box"] as const) {
      const key = "child@child_1";
      const ref = {
        page: undefined,
        creating: undefined,
        pageUrl: "https://main.example/",
        pageTitle: "Main",
        screenshot: undefined,
        screenshotAt: 0,
        sensitiveUids: new Set(),
        origin: "browser",
        ownsPage: true,
        appLabel: undefined,
        appConnId: undefined,
        appPages: new Set(),
        builtinPageMeta: new Map(),
        uidRegistry: {
          getOrAssign: () => 1,
          resolve: () => key,
          fingerprintOf: () => undefined,
        },
        snapPage: undefined,
        lastSnapshotText: undefined,
      } as unknown as PageRef;
      const uid = ref.uidRegistry.getOrAssign(key);
      let frameCalls = 0;
      const cdp = {
        send: vi.fn(async (method: string) => {
          if (method === "Page.getFrameTree") {
            frameCalls++;
            if (mode === "missing-frame" && frameCalls > 1) {
              return { frameTree: { frame: { id: "main", loaderId: "main" } } };
            }
            return {
              frameTree: {
                frame: { id: "main", loaderId: "main" },
                childFrames: [{ frame: { id: "child", loaderId: "child" } }],
              },
            };
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-child" } };
          if (method === "DOM.getFrameOwner") return mode === "missing-owner" ? {} : { backendNodeId: 99 };
          if (method === "DOM.getBoxModel") return mode === "missing-box" ? {} : { model: { content: [0, 0, 100, 0, 100, 100, 0, 100] } };
          if (method === "Runtime.callFunctionOn") {
            return { result: { value: { ok: false, x: 10, y: 20, needsCdp: true, sameOriginHops: 0 } } };
          }
          return {};
        }),
      } as unknown as CDPSession;
      const page = new FakePage("frame-missing", { url: "https://main.example/" });
      const clickSpy = vi.spyOn(page.mouse, "click");

      const error = await fillBrowserUid(
        { getPageCdp: async () => cdp },
        ref,
        page as never,
        uid,
        "x",
      );

      expect(error, mode).toContain("CROSS_ORIGIN_FRAME_COORDINATES_UNAVAILABLE");
      expect(clickSpy, mode).not.toHaveBeenCalled();
    }
  });
});
