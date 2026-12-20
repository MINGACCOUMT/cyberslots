import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  bindHttpDeliveryLifecycle,
  createDeliveryLatch,
  HttpBodyTooLargeError,
  invokeWithAbort,
  normalizeMcpArgs,
  readHttpBody,
} from './mcpCallKernel';

describe('mcpCallKernel', () => {
  it('DeliveryLatch：首次结算获胜且只触发一次，迟到注册立即回放', () => {
    const latch = createDeliveryLatch();
    const seen: boolean[] = [];
    latch.settle(false);
    latch.settle(true);
    expect(latch.isSettled()).toBe(true);
    expect(latch.outcome()).toBe(false);

    latch.onDeliverySettled((ok) => seen.push(ok));
    latch.settle(true);
    expect(seen).toEqual([false]);
  });

  it('DeliveryLatch：先订阅后结算仅触发首值，隔离观察者抛错', () => {
    const latch = createDeliveryLatch();
    const cb = vi.fn(() => {
      throw new Error('observer boom');
    });
    latch.onDeliverySettled(cb);
    expect(() => latch.settle(true)).not.toThrow();
    latch.settle(false);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith(true);
  });

  it('invokeWithAbort：中止后立即抛出 AbortError 且吞噬底层晚拒绝', async () => {
    const ac = new AbortController();
    let rejectInner!: (err: Error) => void;
    const inner = new Promise<string>((_, reject) => {
      rejectInner = reject;
    });

    const raced = invokeWithAbort(inner, ac.signal, 'test-tool');
    ac.abort();
    await expect(raced).rejects.toMatchObject({ name: 'AbortError' });

    // 底层晚拒绝不得变成 unhandledRejection
    rejectInner(new Error('late failure'));
    await new Promise((r) => setTimeout(r, 10));
  });

  it('normalizeMcpArgs：解包双重编码的 JSON 对象，拒绝数组与非对象', () => {
    expect(normalizeMcpArgs({ a: 1 })).toEqual({ a: 1 });
    expect(normalizeMcpArgs('{"url":"https://example.com"}')).toEqual({ url: 'https://example.com' });
    expect(normalizeMcpArgs('[1,2,3]')).toEqual({});
    expect(normalizeMcpArgs('not-json')).toEqual({});
    expect(normalizeMcpArgs(null)).toEqual({});
  });

  it('bindHttpDeliveryLifecycle：早于写回的 close 立即结算 false 并触发断连回调；忽略 req.destroyed', () => {
    const req = Object.assign(new EventEmitter(), { destroyed: true }) as unknown as IncomingMessage;
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writableFinished: false,
      writeHead: vi.fn().mockReturnThis(),
      end: vi.fn((_body: string, cb?: () => void) => {
        (res as unknown as { writableFinished: boolean; writableEnded: boolean }).writableFinished = true;
        (res as unknown as { writableFinished: boolean; writableEnded: boolean }).writableEnded = true;
        cb?.();
      }),
      destroy: vi.fn(),
    }) as unknown as ServerResponse;

    const latch = createDeliveryLatch();
    const onDisconnect = vi.fn();
    const binding = bindHttpDeliveryLifecycle(req, res, latch, onDisconnect);

    // req.destroyed=true（readBody 后常态）不得误判为断连
    binding.writeJson(200, '{"ok":true}');
    expect(latch.outcome()).toBe(true);
    expect(onDisconnect).not.toHaveBeenCalled();

    // 早于写入的 close 必须触发 false 与断连回调
    const req2 = new EventEmitter() as unknown as IncomingMessage;
    const res2 = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writableFinished: false,
      destroy: vi.fn(),
    }) as unknown as ServerResponse;
    const latch2 = createDeliveryLatch();
    const onDisconnect2 = vi.fn();
    bindHttpDeliveryLifecycle(req2, res2, latch2, onDisconnect2);
    res2.emit('close');
    expect(latch2.outcome()).toBe(false);
    expect(onDisconnect2).toHaveBeenCalledTimes(1);
  });

  it('DeliveryLatch 支持多订阅者互不覆盖且异常隔离（网关清理 + XAgent 结算并存）', () => {
    const latch = createDeliveryLatch();
    const seenA: boolean[] = [];
    const seenB: boolean[] = [];
    latch.onDeliverySettled(() => {
      throw new Error('observer A threw');
    });
    latch.onDeliverySettled((ok) => seenA.push(ok));
    latch.onDeliverySettled((ok) => seenB.push(ok));
    latch.settle(false);
    latch.settle(true);
    expect(seenA).toEqual([false]);
    expect(seenB).toEqual([false]);
    const late: boolean[] = [];
    latch.onDeliverySettled((ok) => late.push(ok));
    expect(late).toEqual([false]);
  });

  it('readHttpBody 超限时抛 HttpBodyTooLargeError 并 pause（不提前 destroy 阻断 413 写回）', async () => {
    const req = Object.assign(new EventEmitter(), {
      pause: vi.fn(),
      destroy: vi.fn(),
    }) as unknown as IncomingMessage & { pause: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
    const p = readHttpBody(req, 10);
    req.emit('data', Buffer.from('0123456789012345'));
    await expect(p).rejects.toBeInstanceOf(HttpBodyTooLargeError);
    expect(req.pause).toHaveBeenCalledTimes(1);
    expect(req.destroy).not.toHaveBeenCalled();
  });
});
