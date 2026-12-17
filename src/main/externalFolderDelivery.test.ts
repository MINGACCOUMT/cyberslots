import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import {
  ExternalFolderDeliveryQueue,
  ExternalFolderWindowDelivery,
  type ExternalFolderTargetWindow,
} from './externalFolderDelivery';

const source = { bootId: 'boot-test', sweptDescendant: false };

describe('ExternalFolderDelivery', () => {
  it('未 ACK 事件可在重载后重放，ACK 后才真正出队', () => {
    const delivery = new ExternalFolderDeliveryQueue();
    const send = vi.fn();
    delivery.enqueue('/project', source);

    delivery.flush(send);
    expect(delivery.size).toBe(1);
    expect(send).toHaveBeenCalledWith({ id: 1, folder: '/project' });

    delivery.flush(send);
    expect(send).toHaveBeenCalledTimes(1);
    delivery.replayPending(send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({ id: 1, folder: '/project' });

    expect(delivery.ack(1)).toBe(true);
    expect(delivery.size).toBe(0);
    delivery.flush(send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(delivery.ack(1)).toBe(false);
  });

  it('重复事件只抑制新项，不删除尚未 ACK 的原事件', () => {
    const onDuplicate = vi.fn();
    const delivery = new ExternalFolderDeliveryQueue(onDuplicate);
    const send = vi.fn();
    delivery.enqueue('/same', source);
    delivery.enqueue('/same', source);

    delivery.flush(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(delivery.size).toBe(1);
    expect(onDuplicate).toHaveBeenCalledWith('/same', expect.any(String), expect.any(Number));

    expect(delivery.ack(1)).toBe(true);
    delivery.flush(send);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('不同目录按 FIFO 投递并分别 ACK', () => {
    const delivery = new ExternalFolderDeliveryQueue();
    const send = vi.fn();
    delivery.enqueue('/one', source);
    delivery.enqueue('/two', source);
    delivery.flush(send);
    expect(send.mock.calls.map((call) => call[0])).toEqual([
      { id: 1, folder: '/one' },
      { id: 2, folder: '/two' },
    ]);

    expect(delivery.ack(1)).toBe(true);
    expect(delivery.size).toBe(1);
    delivery.flush(send);
    expect(send).toHaveBeenLastCalledWith({ id: 2, folder: '/two' });
    expect(delivery.ack(2)).toBe(true);
    expect(delivery.size).toBe(0);
  });

  it('重放保留 FIFO：未 ACK 旧项与新入队项只各发一次且不倒序', () => {
    const delivery = new ExternalFolderDeliveryQueue();
    const send = vi.fn();
    delivery.enqueue('/first', source);
    delivery.flush(send);
    delivery.enqueue('/second', source);
    delivery.replayPending(send);
    expect(send.mock.calls.map((call) => call[0])).toEqual([
      { id: 1, folder: '/first' },
      { id: 1, folder: '/first' },
      { id: 2, folder: '/second' },
    ]);
  });

  it('swept 回声首到即抑制，elapsedMs 不取纪元差', () => {
    const onDuplicate = vi.fn();
    const delivery = new ExternalFolderDeliveryQueue(onDuplicate);
    const send = vi.fn();
    delivery.enqueue('/echo', { bootId: 'swept-boot', sweptDescendant: true });
    delivery.flush(send);
    expect(send).not.toHaveBeenCalled();
    expect(delivery.size).toBe(0);
    expect(onDuplicate).toHaveBeenCalledWith('/echo', 'swept-descendant', undefined);
  });

  it('普通新事件不会重发未 ACK 旧项；发送异常保留重试资格', () => {
    const delivery = new ExternalFolderDeliveryQueue();
    const send = vi.fn();
    delivery.enqueue('/one', source);
    delivery.flush(send);
    delivery.enqueue('/two', source);
    delivery.flush(send);
    expect(send.mock.calls.map((call) => call[0])).toEqual([
      { id: 1, folder: '/one' },
      { id: 2, folder: '/two' },
    ]);

    const failing = new ExternalFolderDeliveryQueue();
    const failOnce = vi.fn()
      .mockImplementationOnce(() => { throw new Error('destroyed'); })
      .mockImplementation(() => undefined);
    failing.enqueue('/retry', source);
    failing.flush(failOnce);
    expect(failing.size).toBe(1);
    failing.flush(failOnce);
    expect(failOnce).toHaveBeenCalledTimes(2);
    expect(delivery.ack(1.5)).toBe(false);
    expect(delivery.ack(Number.NaN)).toBe(false);
    expect(delivery.ack(999)).toBe(false);
  });
});

interface FakeWindowHandle {
  win: ExternalFolderTargetWindow;
  send: ReturnType<typeof vi.fn>;
  setLoading: (loading: boolean, mainFrameLoading?: boolean) => void;
  setDestroyed: (destroyed: boolean) => void;
  emitStartNav: (opts?: { isMainFrame?: boolean; isSameDocument?: boolean }) => void;
  emitFinishLoad: () => void;
  emitStopLoading: () => void;
}

function createFakeWindow(): FakeWindowHandle {
  const emitter = new EventEmitter();
  const send = vi.fn();
  let loading = true;
  let mainFrameLoading = true;
  let destroyed = false;
  const webContents = {
    isLoading: () => loading,
    isLoadingMainFrame: () => mainFrameLoading,
    send,
    on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
  };
  const win: ExternalFolderTargetWindow = {
    isDestroyed: () => destroyed,
    webContents: webContents as unknown as ExternalFolderTargetWindow['webContents'],
  };
  return {
    win,
    send,
    setLoading: (nextLoading: boolean, nextMainFrameLoading: boolean = nextLoading) => {
      loading = nextLoading;
      mainFrameLoading = nextMainFrameLoading;
    },
    setDestroyed: (nextDestroyed: boolean) => {
      destroyed = nextDestroyed;
    },
    emitStartNav: ({ isMainFrame = true, isSameDocument = false } = {}) => {
      emitter.emit('did-start-navigation', { isMainFrame, isSameDocument }, 'file:///index.html', isSameDocument, isMainFrame);
    },
    emitFinishLoad: () => {
      emitter.emit('did-finish-load');
    },
    emitStopLoading: () => {
      emitter.emit('did-stop-loading');
    },
  };
}

describe('ExternalFolderWindowDelivery（冷启动与加载竞态）', () => {
  it('冷启动时 did-finish-load 阶段 isLoading 仍为 true，必须在 did-stop-loading 时投递并校验 sender ACK', async () => {
    const queue = new ExternalFolderDeliveryQueue();
    let currentWin: ExternalFolderTargetWindow | undefined;
    const showWindow = vi.fn();
    const coordinator = new ExternalFolderWindowDelivery(queue, {
      getWindow: () => currentWin,
      showWindow,
      sendDelivery: (win, delivery) => win.webContents.send('app:open-external-folder', delivery),
    });

    // 冷启动建窗前已从 process.argv 入队
    coordinator.enqueue('/cold-project', source);

    const fake = createFakeWindow();
    currentWin = fake.win;
    coordinator.attachWindow(fake.win);

    fake.setLoading(true, true);
    fake.emitStartNav({ isMainFrame: true, isSameDocument: false });
    // Electron 44 实测：did-finish-load 及其微任务内 isLoading/isLoadingMainFrame 仍为 true
    fake.emitFinishLoad();
    await Promise.resolve();
    expect(fake.send).not.toHaveBeenCalled();

    // did-stop-loading 前夕主框架才结束加载
    fake.setLoading(false, false);
    fake.emitStopLoading();

    expect(fake.send).toHaveBeenCalledTimes(1);
    expect(fake.send).toHaveBeenCalledWith('app:open-external-folder', { id: 1, folder: '/cold-project' });
    // 冷启动由窗口自身的 revealMainWindow 负责展示，未设置 pendingShow 不额外触发 showWindow
    expect(showWindow).not.toHaveBeenCalled();

    // 校验 ACK 来源：非当前主窗 sender 不可出队
    expect(coordinator.ack({}, 1)).toBe(false);
    expect(queue.size).toBe(1);
    expect(coordinator.ack(fake.win.webContents, 1)).toBe(true);
    expect(queue.size).toBe(0);
  });

  it('主框架加载失败（未触发 did-finish-load 直接 did-stop-loading）不提前投递，重载完成后投递', async () => {
    const queue = new ExternalFolderDeliveryQueue();
    const fake = createFakeWindow();
    const coordinator = new ExternalFolderWindowDelivery(queue, {
      getWindow: () => fake.win,
      showWindow: vi.fn(),
      sendDelivery: (win, delivery) => win.webContents.send('app:open-external-folder', delivery),
    });

    coordinator.enqueue('/recover-project', source);
    coordinator.attachWindow(fake.win);

    // 模拟 did-fail-load → did-stop-loading（无 did-finish-load）
    fake.setLoading(true, true);
    fake.emitStartNav({ isMainFrame: true, isSameDocument: false });
    fake.setLoading(false, false);
    fake.emitStopLoading();
    expect(fake.send).not.toHaveBeenCalled();

    // 恢复重载成功
    fake.setLoading(true, true);
    fake.emitStartNav({ isMainFrame: true, isSameDocument: false });
    fake.emitFinishLoad();
    await Promise.resolve();
    fake.setLoading(false, false);
    fake.emitStopLoading();

    expect(fake.send).toHaveBeenCalledTimes(1);
    expect(fake.send).toHaveBeenCalledWith('app:open-external-folder', { id: 1, folder: '/recover-project' });
  });

  it('在 did-finish-load 与 did-stop-loading 之间到达的 second-instance 在加载结束后拉起窗口并投递', async () => {
    const queue = new ExternalFolderDeliveryQueue();
    const fake = createFakeWindow();
    const showWindow = vi.fn();
    const coordinator = new ExternalFolderWindowDelivery(queue, {
      getWindow: () => fake.win,
      showWindow,
      sendDelivery: (win, delivery) => win.webContents.send('app:open-external-folder', delivery),
    });

    coordinator.attachWindow(fake.win);
    fake.setLoading(true, true);
    fake.emitStartNav({ isMainFrame: true, isSameDocument: false });
    fake.emitFinishLoad();
    await Promise.resolve();

    // 此时 mainFrameLoaded 已为 true 但 isLoadingMainFrame 仍为 true
    coordinator.queueOrSend('/mid-load', source);
    expect(showWindow).not.toHaveBeenCalled();
    expect(fake.send).not.toHaveBeenCalled();

    fake.setLoading(false, false);
    fake.emitStopLoading();
    expect(showWindow).toHaveBeenCalledTimes(1);
    expect(fake.send).toHaveBeenCalledWith('app:open-external-folder', { id: 1, folder: '/mid-load' });
  });

  it('主框架就绪后若子帧 iframe 正在加载（isLoading=true 但 isLoadingMainFrame=false），second-instance 立即投递', async () => {
    const queue = new ExternalFolderDeliveryQueue();
    const fake = createFakeWindow();
    const showWindow = vi.fn();
    const coordinator = new ExternalFolderWindowDelivery(queue, {
      getWindow: () => fake.win,
      showWindow,
      sendDelivery: (win, delivery) => win.webContents.send('app:open-external-folder', delivery),
    });

    coordinator.attachWindow(fake.win);
    fake.setLoading(true, true);
    fake.emitStartNav({ isMainFrame: true, isSameDocument: false });
    fake.emitFinishLoad();
    await Promise.resolve();
    fake.setLoading(false, false);
    fake.emitStopLoading();

    // 后续预览 iframe 导航中：webContents.isLoading() 为 true，但主框架已空闲
    fake.setLoading(true, false);
    fake.emitStartNav({ isMainFrame: false, isSameDocument: false });

    coordinator.queueOrSend('/while-iframe', source);
    expect(showWindow).toHaveBeenCalledTimes(1);
    expect(fake.send).toHaveBeenCalledWith('app:open-external-folder', { id: 1, folder: '/while-iframe' });
  });

  it('未 ACK 投递在页面重载后于新页面 did-stop-loading 时重放', async () => {
    const queue = new ExternalFolderDeliveryQueue();
    const fake = createFakeWindow();
    const coordinator = new ExternalFolderWindowDelivery(queue, {
      getWindow: () => fake.win,
      showWindow: vi.fn(),
      sendDelivery: (win, delivery) => win.webContents.send('app:open-external-folder', delivery),
    });

    coordinator.attachWindow(fake.win);
    fake.setLoading(false, false);
    fake.emitStartNav({ isMainFrame: true, isSameDocument: false });
    fake.emitFinishLoad();
    await Promise.resolve();
    fake.emitStopLoading();

    coordinator.queueOrSend('/reload-project', source);
    expect(fake.send).toHaveBeenCalledTimes(1);

    // 未收到 ACK 即发生页面重载
    fake.setLoading(true, true);
    fake.emitStartNav({ isMainFrame: true, isSameDocument: false });
    fake.emitFinishLoad();
    await Promise.resolve();
    expect(fake.send).toHaveBeenCalledTimes(1);

    fake.setLoading(false, false);
    fake.emitStopLoading();
    expect(fake.send).toHaveBeenCalledTimes(2);
    expect(fake.send).toHaveBeenLastCalledWith('app:open-external-folder', { id: 1, folder: '/reload-project' });
  });
});
