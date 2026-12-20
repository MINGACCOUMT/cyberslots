/**
 * mcpCallKernel — 传输无关的内置 MCP 工具调用内核（纯叶子模块）。
 *
 * 为什么抽离（契约 202 / 641 / 714 / 758）：
 *   `McpLoopback`（stdio 子进程 HTTP 回环 + OMP 进程内直调）与
 *   `BuiltinMcpHttpGateway`（共享宿主 Streamable HTTP 网关）共用完全相同的
 *   参数容错、一次性投递终局结算（`DeliveryLatch`）、HTTP 断连判定（禁读
 *   `req.destroyed`）以及 `AbortSignal` 取消与晚拒绝吞噬语义。收口到本模块后
 *   消除双写漂移，保证「每条传输只有一个终局写者」。
 *
 * 叶子模块：仅依赖 `node:http`，绝不 import electron / SessionManager / 引擎适配器。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

/** 一次性投递终局门闩：首态获胜、只触发一次、迟到注册立即回放。 */
export interface DeliveryLatch {
  /** 订阅投递终局；若在订阅前已结算，同步立即回放终局结果。 */
  onDeliverySettled(cb: (ok: boolean) => void): void;
  /** 写入终局（幂等，仅首次调用生效）。 */
  settle(ok: boolean): void;
  /** 是否已结算。 */
  isSettled(): boolean;
  /** 当前终局值（未结算为 undefined）。 */
  outcome(): boolean | undefined;
}

export function createDeliveryLatch(): DeliveryLatch {
  let settledOutcome: boolean | undefined;
  const listeners = new Set<(ok: boolean) => void>();

  return {
    onDeliverySettled(cb: (ok: boolean) => void): void {
      if (settledOutcome !== undefined) {
        try {
          cb(settledOutcome);
        } catch {
          // 隔离观察者异常，避免影响主链路
        }
        return;
      }
      listeners.add(cb);
    },
    settle(ok: boolean): void {
      if (settledOutcome !== undefined) return;
      settledOutcome = ok;
      const snapshot = [...listeners];
      listeners.clear();
      for (const cb of snapshot) {
        try {
          cb(ok);
        } catch {
          // 隔离观察者异常
        }
      }
    },
    isSettled(): boolean {
      return settledOutcome !== undefined;
    },
    outcome(): boolean | undefined {
      return settledOutcome;
    },
  };
}

/** 构造标准 AbortError（`err.name === 'AbortError'`）。 */
export function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * 将底层业务调用 promise 与可选 `AbortSignal` 联结：
 *   · 中止后立即 reject `AbortError`；
 *   · 主动吞噬底层 `callPromise` 晚到的 rejection，杜绝 `unhandledRejection`（契约 758）。
 */
export async function invokeWithAbort<T>(
  callPromise: Promise<T>,
  signal?: AbortSignal,
  label = 'MCP call',
): Promise<T> {
  if (!signal) return callPromise;
  if (signal.aborted) {
    void callPromise.catch(() => undefined);
    throw createAbortError(`${label} aborted`);
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(createAbortError(`${label} aborted`));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = await Promise.race([callPromise, abortPromise]);
    if (signal.aborted) {
      throw createAbortError(`${label} aborted`);
    }
    return result;
  } catch (err) {
    void callPromise.catch(() => undefined);
    throw err;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** 参数容错：个别引擎的 MCP 客户端会把 arguments 双重编码成 JSON 字符串传来
 *  （对象形态才是 MCP 标准）—— 能解则解，解不开交给工具参数校验如实报错。 */
export function normalizeMcpArgs(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed;
    } catch {
      /* 保持原值，工具侧参数错误会如实反馈给模型 */
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 请求体超出字节预算时抛出的显式错误（供 HTTP 入口返回真实 413 并在写完响应后关闭连接）。 */
export class HttpBodyTooLargeError extends Error {
  constructor(message = 'body too large') {
    super(message);
    this.name = 'HttpBodyTooLargeError';
  }
}

/** 读 HTTP 请求体（UTF-8 字节预算）：超限立刻停止缓冲并抛出 `HttpBodyTooLargeError`，
 *  不提前同步 `req.destroy()`，让调用方能够完整写出 `413 Payload Too Large` 再关闭连接。 */
export function readHttpBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let failed = false;
    req.on('data', (chunk: Buffer | string) => {
      if (failed) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        failed = true;
        chunks.length = 0;
        req.pause();
        reject(new HttpBodyTooLargeError('body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
  });
}

export interface HttpDeliveryBinding {
  isAborted(): boolean;
  /**
   * 写入 JSON 响应并在 `res.end` 回调中结算 `DeliveryLatch`。
   * 注：Node Readable 默认 autoDestroy=true，readBody 读完后 `req.destroyed` 即变 true，
   * 严禁将其用作断连判据（契约 641）。
   */
  writeJson(status: number, json: string, extraHeaders?: Record<string, string>): void;
}

/**
 * 绑定 HTTP 请求/响应断连生命周期到最外层 `DeliveryLatch`（与可选断连回调）。
 * 传输层是唯一终局写者：仅当响应完整写完且未断连时才回调 `settle(true)`。
 */
export function bindHttpDeliveryLifecycle(
  req: IncomingMessage,
  res: ServerResponse,
  latch: DeliveryLatch,
  onDisconnect?: () => void,
): HttpDeliveryBinding {
  let aborted = false;
  const markDisconnected = (): void => {
    if (aborted) return;
    aborted = true;
    latch.settle(false);
    try {
      onDisconnect?.();
    } catch {
      // 忽略断连回调异常
    }
  };

  req.once('aborted', markDisconnected);
  res.once('error', markDisconnected);
  res.once('close', () => {
    if (!res.writableFinished) markDisconnected();
  });

  return {
    isAborted: () => aborted,
    writeJson(status: number, json: string, extraHeaders?: Record<string, string>): void {
      if (aborted || latch.isSettled() || res.destroyed || res.writableEnded) {
        latch.settle(false);
        if (!res.destroyed && !res.writableEnded) res.destroy();
        return;
      }
      res
        .writeHead(status, { 'content-type': 'application/json', ...extraHeaders })
        .end(json, () => {
          latch.settle(!aborted && !res.destroyed && res.writableFinished);
        });
    },
  };
}
