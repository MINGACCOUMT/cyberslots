import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";

import { applyResponseBody } from "./netBuffer";
import { onNetRequest, onNetWebSocketFrame } from "./netCapture";
import { handleConsoleMessage, handleDidFailNavigation, handleDidNavigate, handleDidStartNavigation } from "./webSessionPartition";
import type { WebGroup, WebTab } from "./webBrowserTypes";

function tabOf(owner: "agent" | "user"): WebTab {
  return {
    id: "tab-1",
    owner,
    debugDocumentSeq: 1,
    debugPreserve: false,
    netNavPending: false,
    consoleLog: [],
    consoleSeq: 0,
    consoleErrors: [],
    consoleErrorEntries: [],
    netLog: [],
    netMime: new Map(),
    netExtra: new Map(),
    netSessions: new Map(),
    netDisabledSessions: new Set(),
    netFinished: new Set(),
    netHop: new Map(),
    netBodyBytes: 0,
    netErrors: [],
    netErrorEntries: [],
    captureReady: true,
    dbg: null,
    debugPending: { console: [], network: [] },
    debugWatch: false,
  } as unknown as WebTab;
}

function request(id: string) {
  return { requestId: id, type: "XHR", request: { method: "GET", url: `https://a.example/${id}`, headers: {} } };
}

function emitConsole(tab: WebTab, text: string): void {
  handleConsoleMessage({
    g: { sessionId: "s1" } as WebGroup,
    tab,
    level: "error",
    message: text,
    sourceId: "https://a.example/app.js",
    lineNumber: 1,
    debugPush: vi.fn(),
    pushState: vi.fn(),
  });
}

describe("文档提交边界与导航证据", () => {
  it("agent 在导航开始时用待提交代次，提交后才切当前文档并保留历史", () => {
    const tab = tabOf("agent");
    emitConsole(tab, "old-error");
    onNetRequest(tab, request("old"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn());
    emitConsole(tab, "new-error");
    onNetRequest(tab, request("new"), vi.fn());

    expect(tab.debugDocumentSeq).toBe(1);
    expect(tab.debugPendingDocumentSeq).toBe(2);
    expect(tab.netRequestDocuments?.get("new")).toBe(2);
    handleDidNavigate("s1", tab, true, vi.fn());
    expect(tab.debugDocumentSeq).toBe(2);
    expect(tab.debugPendingDocumentSeq).toBeUndefined();
    expect(tab.consoleLog.map((entry) => entry.navigationId)).toEqual([1, 2]);
    expect(tab.netLog.map((entry) => entry.navigationId)).toEqual([1, 2]);
    expect(tab.netLog[1]!.navStart).toBe(true);
  });

  it("pushState/hash 等 same-document 导航不推进代次也不清用户 tab 证据", () => {
    const tab = tabOf("user");
    emitConsole(tab, "current-error");
    onNetRequest(tab, request("current"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn(), true);

    expect(tab.debugDocumentSeq).toBe(1);
    expect(tab.debugPendingDocumentSeq).toBeUndefined();
    expect(tab.consoleLog).toHaveLength(1);
    expect(tab.netLog).toHaveLength(1);
    expect(tab.consoleErrorEntries?.[0]?.navigationId).toBe(1);
  });

  it("失败或取消导航保留旧文档，并把未提交尝试标为未知而非当前文档", () => {
    const tab = tabOf("user");
    emitConsole(tab, "old-error");
    onNetRequest(tab, request("old"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn());
    onNetRequest(tab, request("aborted"), vi.fn());
    handleDidFailNavigation(tab, true);

    expect(tab.debugDocumentSeq).toBe(1);
    expect(tab.debugPendingDocumentSeq).toBeUndefined();
    expect(tab.netLog.map((entry) => [entry.id, entry.navigationId])).toEqual([["old", 1], ["aborted", 0]]);
    expect(tab.netRequestDocuments?.get("aborted")).toBe(0);
    expect(tab.consoleLog.map((entry) => entry.navigationId)).toEqual([1]);
  });

  it("非 preserve 用户 tab 提交时只清旧 console，网络证据按代次全部保留", () => {
    const tab = tabOf("user");
    emitConsole(tab, "old-error");
    onNetRequest(tab, request("old"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn());
    emitConsole(tab, "new-error");
    onNetRequest(tab, request("new"), vi.fn());
    handleDidNavigate("s1", tab, true, vi.fn());

    expect(tab.consoleLog.map((entry) => [entry.text, entry.navigationId])).toEqual([["new-error", 2]]);
    expect(tab.netLog.map((entry) => [entry.id, entry.navigationId])).toEqual([["old", 1], ["new", 2]]);
    expect(tab.consoleErrors).toHaveLength(1);
  });

  it("被后续导航替换的待提交尝试不会混入最终文档", () => {
    const tab = tabOf("agent");
    handleDidStartNavigation("s1", tab, true, vi.fn());
    onNetRequest(tab, request("aborted"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn());
    onNetRequest(tab, request("final"), vi.fn());
    handleDidNavigate("s1", tab, true, vi.fn());

    expect(tab.debugDocumentSeq).toBe(2);
    expect(tab.netLog.map((entry) => [entry.id, entry.navigationId])).toEqual([["aborted", 0], ["final", 2]]);
  });

  it("跨文档提交后丢弃旧文档网络正文与流帧但保留条目元数据与 navigationId（契约 595）", () => {
    for (const owner of ["agent", "user"] as const) {
      const tab = tabOf(owner);
      onNetRequest(tab, request("old-http"), vi.fn());
      tab.netBodyBytes = applyResponseBody(tab.netLog[0]!, "old-response-body", tab.netBodyBytes, 65_536, true);
      onNetRequest(tab, { requestId: "old-ws", type: "WebSocket", request: { method: "GET", url: "wss://a.example/ws" } }, vi.fn());
      onNetWebSocketFrame(tab, { requestId: "old-ws", response: { opcode: 1, payloadData: "ws-msg" } }, "received", vi.fn());

      handleDidStartNavigation("s1", tab, true, vi.fn());
      onNetRequest(tab, request("new-http"), vi.fn());
      tab.netBodyBytes = applyResponseBody(tab.netLog[2]!, "new-response-body", tab.netBodyBytes, 65_536, true);
      handleDidNavigate("s1", tab, true, vi.fn());

      expect(tab.netLog.map((e) => [e.id, e.navigationId])).toEqual([
        ["old-http", 1],
        ["old-ws", 1],
        ["new-http", 2],
      ]);
      expect(tab.netLog[0]!.body).toBeUndefined();
      expect(tab.netLog[0]!.bodyTruncated).toBe(true);
      expect(tab.netLog[1]!.body).toBeUndefined();
      expect(tab.netAgentStreams?.get("old-ws")?.frames).toEqual([]);
      expect(tab.netAgentStreams?.get("old-ws")?.capturedFrames).toBe(1);
      expect(tab.netAgentStreamBytes).toBe(0);
      expect(tab.netLog[2]!.body).toBe("new-response-body");
      expect(tab.netBodyBytes).toBe("new-response-body".length);
    }
  });

  it("debugPreserve 或 recording 为真时，导航不清理旧文档网络正文", () => {
    for (const flag of ["debugPreserve", "recording"] as const) {
      const tab = tabOf("user");
      if (flag === "debugPreserve") tab.debugPreserve = true;
      else tab.recording = true;
      onNetRequest(tab, request("old-http"), vi.fn());
      tab.netBodyBytes = applyResponseBody(tab.netLog[0]!, "keep-me", tab.netBodyBytes, 65_536, true);
      handleDidStartNavigation("s1", tab, true, vi.fn());
      handleDidNavigate("s1", tab, true, vi.fn());
      expect(tab.netLog[0]!.body).toBe("keep-me");
      expect(tab.netBodyBytes).toBe("keep-me".length);
    }
  });

  it("handleConsoleMessage 在真实 --expose-gc V8 堆下释放 2MB 父串引用", async () => {
    const bundled = await build({
      stdin: {
        contents: `
          import v8 from 'node:v8';
          import { handleConsoleMessage } from './src/main/webbrowser/webSessionPartition.ts';
          const tab = {
            id: 't1',
            owner: 'agent',
            debugDocumentSeq: 1,
            consoleLog: [],
            consoleSeq: 0,
            consoleErrors: [],
            consoleErrorEntries: [],
            netLog: [],
            netErrors: [],
            debugPending: { console: [], network: [] },
          };
          const g = { sessionId: 's1' };
          for (let i = 0; i < 60; i++) {
            const big = 'prefix-' + i + '-' + (String(i % 10) + 'Z').repeat(1_000_000);
            handleConsoleMessage({
              g,
              tab,
              level: i % 2 === 0 ? 'error' : 'log',
              message: big,
              sourceId: 'https://a.example/app.js',
              lineNumber: 1,
              channel: 'wc',
              debugPush: () => undefined,
              pushState: () => undefined,
            });
          }
          global.gc();
          global.gc();
          const lo = v8.getHeapSpaceStatistics().find((s) => s.space_name === 'large_object_space')?.space_used_size ?? 0;
          process.stdout.write(JSON.stringify({
            heapMb: process.memoryUsage().heapUsed / 1048576,
            loMb: lo / 1048576,
            n: tab.consoleLog.length,
          }));
        `,
        resolveDir: process.cwd(),
        loader: "ts",
      },
      bundle: true,
      platform: "node",
      format: "esm",
      write: false,
      alias: { "@shared": resolve(process.cwd(), "src/shared") },
      plugins: [
        {
          name: "stub-electron",
          setup(build) {
            build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "electron-stub" }));
            build.onLoad({ filter: /.*/, namespace: "electron-stub" }, () => ({
              contents: "export const app = { getPath: () => '/tmp' }; export const BrowserWindow = {}; export const dialog = {}; export const screen = {}; export const session = {}; export const shell = {};",
              loader: "js",
            }));
          },
        },
      ],
    });
    const raw = execFileSync(process.execPath, ["--expose-gc", "--input-type=module"], {
      input: bundled.outputFiles[0]!.text,
      encoding: "utf8",
    });
    const stats = JSON.parse(raw) as { heapMb: number; loMb: number; n: number };
    expect(stats.n).toBe(60);
    expect(stats.loMb).toBeLessThan(20);
    expect(stats.heapMb).toBeLessThan(40);
  });

  it("下载/取消导航触发 handleDidFailNavigation 后，后续请求仍归属当前文档且超大 data: source 被限长", () => {
    const tab = tabOf("user");
    handleDidStartNavigation("s1", tab, true, vi.fn());
    expect(tab.debugPendingDocumentSeq).toBe(2);
    // 模拟 did-fail-provisional-load（如点击下载链接取消页面导航）
    handleDidFailNavigation(tab, true);
    expect(tab.debugPendingDocumentSeq).toBeUndefined();
    onNetRequest(tab, request("after-download"), vi.fn());
    expect(tab.netLog[0]?.navigationId).toBe(1);

    const hugeDataUrl = `data:text/javascript,${"x".repeat(10_000)}`;
    handleConsoleMessage({
      g: { sessionId: "s1" } as WebGroup,
      tab,
      level: "error",
      message: "boom",
      sourceId: hugeDataUrl,
      lineNumber: 7,
      debugPush: vi.fn(),
      pushState: vi.fn(),
    });
    expect(tab.consoleLog[0]?.source?.length).toBeLessThanOrEqual(520);
    expect(tab.consoleErrors[0]?.length).toBeLessThanOrEqual(500);
  });
});
