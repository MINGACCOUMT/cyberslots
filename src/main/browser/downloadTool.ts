/**
 * downloads —— 当前 Agent 自己页签的下载清单、终态等待与落盘完整性校验。
 * 绝对路径永不离开主进程；SHA-256 由宿主从安全文件描述符流式计算。
 */
import { L } from "../i18n";
import { sleep } from "../util/async";
import type { AgentDownloadSnapshotItem, AgentDownloadVerifyResult } from "../webbrowser/downloadAgent";
import type { BrowserToolDef } from "./policyCoreSchemas";
import { textResult, type PageToolResult } from "./toolResult";

export const DOWNLOADS_TOOL_DEF: BrowserToolDef = {
  name: "downloads",
  tier: "read",
  description: "List/wait/verify owned downloads; verify size + SHA-256, never paths.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "wait", "verify"] },
      id: { type: "string" },
      timeoutMs: { type: "integer", minimum: 1000, maximum: 120000, description: "wait timeout (default 30000)." },
    },
    required: ["action"],
  },
};

export interface DownloadsToolHost {
  agentDownloadSnapshot?: (sessionId: string) => Promise<AgentDownloadSnapshotItem[]>;
  agentDownloadVerify?: (sessionId: string, id: string) => Promise<AgentDownloadVerifyResult>;
}

export function validateDownloadsArgs(args: Record<string, unknown>): string | undefined {
  const action = args.action;
  if (action !== "list" && action !== "wait" && action !== "verify") {
    return L("downloads 的 action 需为 list/wait/verify", "downloads action must be list, wait, or verify");
  }
  if (action !== "list" && (typeof args.id !== "string" || !args.id.trim())) {
    return L(`downloads ${action} 需要非空 id`, `downloads ${action} requires a non-empty id`);
  }
  if (
    args.timeoutMs !== undefined &&
    (typeof args.timeoutMs !== "number" || !Number.isInteger(args.timeoutMs) || args.timeoutMs < 1000 || args.timeoutMs > 120_000)
  ) {
    return L("downloads 的 timeoutMs 需为 1000-120000 整数", "downloads timeoutMs must be an integer between 1000 and 120000");
  }
  return undefined;
}

function json(value: unknown, isError = false): PageToolResult {
  return textResult(JSON.stringify(value), isError);
}

function unsupported(): PageToolResult {
  return json({
    ok: false,
    errorCode: "CAPABILITY_UNSUPPORTED",
    capability: "downloads",
    hint: L("当前宿主没有内置下载记录；请在 builtin 模式的 agent 页签中触发下载", "The current host has no built-in download ledger; trigger downloads from an agent tab in builtin mode"),
  }, true);
}

function terminal(item: AgentDownloadSnapshotItem): boolean {
  return item.state === "completed" || item.state === "cancelled" || item.state === "interrupted";
}

export async function runDownloadsTool(
  host: DownloadsToolHost,
  sessionId: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PageToolResult> {
  const action = args.action;
  const snapshot = host.agentDownloadSnapshot;
  if (action === "verify") {
    if (!host.agentDownloadVerify) return unsupported();
    const id = String(args.id ?? "").trim();
    const verification = await host.agentDownloadVerify(sessionId, id);
    if (!verification.ok) return json({ ...verification, errorCode: "DOWNLOAD_VERIFY_FAILED" }, true);
    return json({
      ok: verification.sizeMatch,
      id,
      verification,
      ...(verification.sizeMatch ? {} : { errorCode: "DOWNLOAD_SIZE_MISMATCH" }),
    }, verification.sizeMatch === false);
  }
  if (!snapshot) return unsupported();
  if (action === "list") {
    const downloads = await snapshot(sessionId);
    return json({ ok: true, count: downloads.length, downloads });
  }
  const id = String(args.id ?? "").trim();

  const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000;
  const startedAt = Date.now();
  for (;;) {
    if (signal?.aborted) {
      return json({ ok: false, errorCode: "DOWNLOAD_WAIT_CANCELLED", id }, true);
    }
    const downloads = await snapshot(sessionId);
    const item = downloads.find((entry) => entry.id === id);
    if (!item) {
      return json({ ok: false, errorCode: "DOWNLOAD_NOT_FOUND", id }, true);
    }
    if (terminal(item)) {
      if (item.state !== "completed") {
        return json({ ok: false, errorCode: "DOWNLOAD_NOT_COMPLETED", download: item }, true);
      }
      if (item.sizeMatch === false) {
        return json({ ok: false, errorCode: "DOWNLOAD_SIZE_MISMATCH", download: item }, true);
      }
      return json({ ok: true, download: item });
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) {
      return json({ ok: false, errorCode: "DOWNLOAD_WAIT_TIMEOUT", id, timeoutMs, lastKnown: item }, true);
    }
    await sleep(Math.min(200, Math.max(1, timeoutMs - elapsed)));
  }
}
