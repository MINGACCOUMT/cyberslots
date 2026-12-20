/**
 * BuiltinMcpHttpGateway — 共享宿主引擎（OpenCode / DSH）的单一标准 MCP Streamable HTTP 网关。
 *
 * 设计契约（两轮架构审定收口）：
 *   1. **只服务 4 路内置 CyberSlots MCP**（`cyberslots-browser` / `cyberslots-computer` /
 *      `cyberslots-agents` / `cyberslots-sessions`），用户外部 MCP 走引擎原生客户端直连；
 *   2. **极简标准 MCP Streamable HTTP**：POST JSON-RPC 2.0（`application/json` 应答 / 通知 202），
 *      GET & DELETE 明确回 `405 Method Not Allowed`（OpenCode 2.6.5 与 DSH `@modelcontextprotocol/client@2.2.0`
 *      均原生兼容无 `Mcp-Session-Id` + GET 405）；
 *   3. **`server.requestTimeout = 0`**（防 Node 24 默认 300s 提前杀掉 3600s `agent_wait` 长阻塞，Blocker 9）；
 *   4. **最外层 HTTP 独占 `onDeliverySettled` 终局写权**（经 `mcpCallKernel` 绑定 `DeliveryLatch` +
 *      `bindHttpDeliveryLifecycle`，禁读 `req.destroyed`，仅 `res.end` 且 `writableFinished` 才 `true`，契约 641 / 714）；
 *   5. **有界关闭**：`close()` 先 abort 全部在途调用，再关监听并在短宽限后销毁残余 socket，绝不被长连接卡死（P0-5）。
 *
 * 叶子边界：不 import electron / SessionManager / 具体引擎适配器。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { redactErrorRaw } from '@shared/errorDetail';
import type { BuiltinMcpGatewayServer } from './mcpLoopback';
import {
  bindHttpDeliveryLifecycle,
  createDeliveryLatch,
  HttpBodyTooLargeError,
  invokeWithAbort,
  normalizeMcpArgs,
  readHttpBody,
} from './mcpCallKernel';
import { log } from '../log/logger';
import type { SessionMcpRouter, SharedMcpEngineId } from '../engine/mcp/SessionMcpRouter';

const GATEWAY_ROUTE_RE = /^\/mcp\/(opencode|dsh)\/([^/?#]+)$/;
const OPENCODE_SESSION_META_KEY = 'ai.opencode/sessionID';
const DSH_SESSION_HEADER = 'x-cyberslots-dsh-session';
const DEFAULT_CLOSE_GRACE_MS = 250;
const CANCEL_REQUIRES_SESSION_ID: Record<SharedMcpEngineId, boolean> = {
  opencode: false,
  dsh: true,
};

export interface BuiltinMcpHttpGatewayOptions {
  readonly router: SessionMcpRouter;
  /** 按 `(providerId, engine)` 渲染标准 MCP `initialize.result.instructions`（与 contextSeed 同源）。 */
  readonly renderInstructions?: (providerId: string, engine: SharedMcpEngineId) => string;
  /** 关闭时销毁残余长连接 socket 的宽限（ms，单测可设极小值）。 */
  readonly closeGraceMs?: number;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function bearerTokenOf(req: IncomingMessage): string {
  const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

const CLAIMED_SESSION_EXTRACTORS: Record<
  SharedMcpEngineId,
  (req: IncomingMessage, params: Record<string, unknown> | undefined) => string | undefined
> = {
  opencode: (_req, params) => {
    const meta = params?._meta;
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const sid = (meta as Record<string, unknown>)[OPENCODE_SESSION_META_KEY];
      if (typeof sid === 'string' && sid.trim()) return sid.trim();
    }
    return undefined;
  },
  dsh: (req) => {
    const rawHeader = req.headers[DSH_SESSION_HEADER];
    const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    return typeof header === 'string' && header.trim() ? header.trim() : undefined;
  },
};

function extractClaimedEngineSessionId(
  engine: SharedMcpEngineId,
  req: IncomingMessage,
  params: Record<string, unknown> | undefined,
): string | undefined {
  return CLAIMED_SESSION_EXTRACTORS[engine](req, params);
}

interface InFlightGatewayRpc {
  readonly callId: string;
  readonly engine: SharedMcpEngineId;
  readonly hostGen: number;
  readonly serverName: string;
  readonly engineSessionId: string;
  readonly jsonRpcId: string | number;
  readonly cancel: () => void;
}

export class BuiltinMcpHttpGateway {
  private readonly serversByName = new Map<string, BuiltinMcpGatewayServer>();
  private readonly sockets = new Set<Socket>();
  private readonly inFlightRpc = new Set<InFlightGatewayRpc>();
  private http: Server | undefined;
  private httpPort = 0;
  private starting: Promise<string> | undefined;
  private closing: Promise<void> | undefined;

  constructor(private readonly opts: BuiltinMcpHttpGatewayOptions) {}

  get port(): number {
    return this.httpPort;
  }

  get origin(): string {
    return this.httpPort > 0 ? `http://127.0.0.1:${this.httpPort}` : '';
  }

  registerServer(server: BuiltinMcpGatewayServer): () => void {
    this.serversByName.set(server.serverName, server);
    return () => {
      if (this.serversByName.get(server.serverName) === server) {
        this.serversByName.delete(server.serverName);
      }
    };
  }

  unregisterServer(serverName: string): void {
    this.serversByName.delete(serverName);
  }

  listRegisteredServers(): BuiltinMcpGatewayServer[] {
    return [...this.serversByName.values()];
  }

  /** 懒启动 127.0.0.1 HTTP 网关（幂等、并发汇合、失败可重试）。 */
  ensure(): Promise<string> {
    if (this.closing) return this.closing.then(() => this.ensure());
    if (this.http && this.httpPort > 0) return Promise.resolve(this.origin);
    if (this.starting) return this.starting;
    const task = this.listen();
    this.starting = task;
    const clear = (): void => {
      if (this.starting === task) this.starting = undefined;
    };
    void task.then(clear, clear);
    return task;
  }

  /** 有界关停：先 abort 全部在途调用，再关闭监听并在短宽限后销毁残余长连接 socket。 */
  async close(): Promise<void> {
    if (this.closing) return this.closing;
    const task = this.doClose();
    this.closing = task;
    const clear = (): void => {
      if (this.closing === task) this.closing = undefined;
    };
    void task.then(clear, clear);
    return task;
  }

  private async doClose(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    this.opts.router.abortAllInFlight();
    const server = this.http;
    if (server) {
      const graceMs = this.opts.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          for (const sock of [...this.sockets]) {
            try {
              sock.destroy();
            } catch {
              /* ignore */
            }
          }
          finish();
        }, graceMs);
        timer.unref?.();
        server.close(() => finish());
        for (const sock of [...this.sockets]) {
          try {
            sock.end();
          } catch {
            /* ignore */
          }
        }
      });
    }
    this.sockets.clear();
    this.http = undefined;
    this.httpPort = 0;
    log.info('mcp.gateway', 'builtin MCP HTTP gateway closed');
  }

  private async listen(): Promise<string> {
    const server = createServer((req, res) => {
      void this.onRequest(req, res);
    });
    // Node 24 默认 requestTimeout = 300s，会先于 3600s 杀掉 agent_wait 长阻塞（Blocker 9）。
    server.requestTimeout = 0;
    server.headersTimeout = 60_000;
    server.on('connection', (sock) => {
      this.sockets.add(sock);
      sock.once('close', () => this.sockets.delete(sock));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = (): void => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(0, '127.0.0.1');
      });
    } catch (err) {
      try {
        server.close(() => undefined);
      } catch {
        /* ignore */
      }
      throw err;
    }
    server.on('error', (err) => {
      log.warn('mcp.gateway', 'builtin MCP HTTP gateway server error', {}, err);
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    if (!port) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error('builtin MCP HTTP gateway failed to bind port');
    }
    this.http = server;
    this.httpPort = port;
    log.info('mcp.gateway', 'builtin MCP HTTP gateway listening', { port });
    return this.origin;
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const urlPath = (req.url ?? '').split('?')[0] ?? '';
      if (req.method === 'GET' && urlPath === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        return;
      }

      const match = GATEWAY_ROUTE_RE.exec(urlPath);
      if (!match) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
        return;
      }
      const engine = match[1] as SharedMcpEngineId;
      let serverName: string;
      try {
        serverName = decodeURIComponent(match[2]!);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"bad_server_name"}');
        return;
      }

      const token = bearerTokenOf(req);
      const hostGen = this.opts.router.validateHostToken(engine, token);
      if (hostGen === undefined) {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }

      // Streamable HTTP 极简无状态模式：GET SSE 与 DELETE 均回 405，客户端按规范正常退回 POST-only。
      if (req.method === 'GET' || req.method === 'DELETE') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' }).end('{"error":"method_not_allowed"}');
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' }).end('{"error":"method_not_allowed"}');
        return;
      }

      const server = this.serversByName.get(serverName);
      if (!server) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"unknown_mcp_server"}');
        return;
      }

      let rawBody: string;
      try {
        rawBody = await readHttpBody(req, server.maxBodyBytes);
      } catch (err) {
        const status = err instanceof HttpBodyTooLargeError ? 413 : 400;
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }).end(
            JSON.stringify({ error: redactErrorRaw(err instanceof Error ? err.message : String(err)) }),
            () => {
              if (!req.destroyed) req.destroy();
            },
          );
        } else if (!req.destroyed) {
          req.destroy();
        }
        return;
      }

      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(rawBody) as JsonRpcRequest;
      } catch {
        res
          .writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }

      const { id, method, params } = msg;
      // JSON-RPC 通知：
      //   · `notifications/cancelled` 必须按 `(engine, hostGen, serverName, requestId)` 取消在途调用并锁定
      //     DeliveryLatch(false) —— OpenCode 2.6.5 中断工具时不会断开原 POST 连接，只发该通知；若忽略之，
      //     孤儿 `agent_wait` 会在子任务后续结束时写回废弃连接并误置 `returnedToParent=true`（吞掉 Auto-Return）。
      //   · 其余通知（如 `notifications/initialized`）统一回 202 Accepted。
      if (id === undefined || id === null) {
        if (method === 'notifications/cancelled') {
          this.handleCancelledNotification(req, engine, hostGen, server.serverName, params);
        }
        res.writeHead(202).end();
        return;
      }

      if (method === 'initialize') {
        const instructions = this.opts.renderInstructions?.(server.id, engine)?.trim();
        const result: Record<string, unknown> = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: server.serverName, version: '0.1.0' },
          ...(instructions ? { instructions } : {}),
        };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
        return;
      }

      if (method === 'ping') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
        return;
      }

      if (method === 'tools/list') {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: server.listTools() } }));
        return;
      }

      if (method === 'resources/list') {
        const statusUri = `cyberslots://${server.id}/status`;
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              resources: [{ uri: statusUri, name: `${server.serverName} status`, mimeType: 'text/plain' }],
            },
          }),
        );
        return;
      }

      if (method === 'resources/templates/list') {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } }));
        return;
      }

      if (method === 'resources/read') {
        const uri = typeof params?.uri === 'string' && params.uri ? params.uri : `cyberslots://${server.id}/status`;
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              contents: [{ uri, mimeType: 'text/plain', text: `${server.serverName} MCP server online; see tools/list.` }],
            },
          }),
        );
        return;
      }

      if (method === 'prompts/list') {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id, result: { prompts: [] } }));
        return;
      }

      if (method === 'tools/call') {
        await this.handleToolsCall(req, res, engine, token, server, id, params);
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${String(method ?? '')}` },
        }),
      );
    } catch (err) {
      const msg = redactErrorRaw(err instanceof Error ? err.message : String(err));
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: msg }));
    }
  }

  private async handleToolsCall(
    req: IncomingMessage,
    res: ServerResponse,
    engine: SharedMcpEngineId,
    token: string,
    server: BuiltinMcpGatewayServer,
    id: string | number,
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    const toolName = typeof params?.name === 'string' ? params.name : '';
    if (!toolName) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } }),
      );
      return;
    }

    const claimedEngineSessionId = extractClaimedEngineSessionId(engine, req, params);
    const admission = this.opts.router.beginCall({
      engine,
      token,
      claimedEngineSessionId,
      serverName: server.serverName,
    });
    if (!admission.ok) {
      log.warn('mcp.gateway', 'shared MCP tool call denied (fail-closed)', {
        engine,
        server: server.serverName,
        tool: toolName,
        code: admission.code,
        claimedEngineSessionId: claimedEngineSessionId || undefined,
      });
      if (admission.status === 401) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: admission.code }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: admission.message }], isError: true },
        }),
      );
      return;
    }

    const { binding, callId, controller, release } = admission;
    const latch = createDeliveryLatch();
    const delivery = bindHttpDeliveryLifecycle(req, res, latch, () => controller.abort());
    let writingResponse = false;
    // 任何来源的 abort（notifications/cancelled / 回合取消 / 权限撤销 / 宿主退役 / close）
    // 均先于响应写回锁定 DeliveryLatch(false)。
    const onAbort = (): void => {
      latch.settle(false);
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const rpcEntry: InFlightGatewayRpc = {
      callId,
      engine,
      hostGen: binding.hostGen,
      serverName: server.serverName,
      engineSessionId: binding.engineSessionId,
      jsonRpcId: id,
      cancel: () => {
        latch.settle(false);
        controller.abort();
      },
    };
    this.inFlightRpc.add(rpcEntry);
    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.inFlightRpc.delete(rpcEntry);
      controller.signal.removeEventListener('abort', onAbort);
      release();
    };
    // 将撤单追踪与 Router 占用保留到 DeliveryLatch 真正结算之后再统一清理：
    // 防止 res.end() 背压窗口内迟到的 notifications/cancelled / abortInFlight 找不到目标（审查 P0）；
    // 若在写回背压期间被置为 false，同步销毁尚未 flush 的响应以防滞后写完。
    latch.onDeliverySettled((ok) => {
      if (!ok && writingResponse && !res.writableFinished && !res.destroyed) {
        res.destroy();
      }
      cleanup();
    });
    const normArgs = normalizeMcpArgs(params?.arguments);

    try {
      const result = await invokeWithAbort(
        server.execute(binding.cyberslotsSessionId, toolName, normArgs, {
          callId,
          signal: controller.signal,
          onDeliverySettled: (cb) => latch.onDeliverySettled(cb),
        }),
        controller.signal,
        `${server.serverName}/${toolName}`,
      );
      if (controller.signal.aborted || delivery.isAborted() || latch.isSettled()) {
        latch.settle(false);
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32800, message: 'Request cancelled' } }),
          );
        }
        return;
      }
      const json = JSON.stringify({ jsonrpc: '2.0', id, result });
      writingResponse = true;
      delivery.writeJson(200, json);
    } catch (err) {
      latch.settle(false);
      if (delivery.isAborted() || res.destroyed || res.writableEnded) {
        if (!res.destroyed && !res.writableEnded) res.destroy();
        return;
      }
      if (controller.signal.aborted) {
        // 客户端仍保活 HTTP 连接（如 OpenCode 走 notifications/cancelled）：干净回 JSON-RPC cancelled 释放连接，
        // 且不走 delivery.writeJson（latch 已锁定 false）。
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32800, message: 'Request cancelled' } }),
        );
        return;
      }
      const text = redactErrorRaw(err instanceof Error ? err.message : String(err));
      const json = JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }], isError: true },
      });
      res.writeHead(200, { 'content-type': 'application/json' }).end(json);
    } finally {
      if (!writingResponse || latch.isSettled()) {
        latch.settle(false);
        cleanup();
      }
    }
  }

  private handleCancelledNotification(
    req: IncomingMessage,
    engine: SharedMcpEngineId,
    hostGen: number,
    serverName: string,
    params: Record<string, unknown> | undefined,
  ): void {
    const rawReqId = params?.requestId;
    if (typeof rawReqId !== 'string' && typeof rawReqId !== 'number') return;
    const claimedSid = extractClaimedEngineSessionId(engine, req, params);
    if (CANCEL_REQUIRES_SESSION_ID[engine] && !claimedSid) return;
    const matches = [...this.inFlightRpc].filter(
      (entry) =>
        entry.engine === engine &&
        entry.hostGen === hostGen &&
        entry.serverName === serverName &&
        entry.jsonRpcId === rawReqId &&
        (!claimedSid || entry.engineSessionId === claimedSid),
    );
    // 多工作区并发下无 sessionID 的 notifications/cancelled 若同时命中多条同 id 请求，
    // 宁可不误杀他会话（交由对应会话的 OpencodeAdapter 回合中断/收尾精确按 sessionID 撤单）。
    if (matches.length !== 1) {
      if (matches.length > 1) {
        log.warn('mcp.gateway', 'ambiguous notifications/cancelled skipped (multiple matching in-flight ids)', {
          engine,
          server: serverName,
          requestId: rawReqId,
          matchCount: matches.length,
        });
      }
      return;
    }
    const target = matches[0]!;
    log.info('mcp.gateway', 'shared MCP tool call cancelled via notifications/cancelled', {
      engine,
      server: serverName,
      requestId: rawReqId,
      callId: target.callId,
    });
    target.cancel();
  }
}
