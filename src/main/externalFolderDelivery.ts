import type { ExternalFolderDelivery as ExternalFolderDeliveryPayload } from '@shared/ipc';

import {
  decideExternalFolderDelivery,
  initialDeliveryState,
  type DeliveryDecision,
  type DeliveryState,
  type ExternalFolderSource,
} from './externalFolderGate';

interface PendingExternalFolder extends ExternalFolderDeliveryPayload {
  source: ExternalFolderSource | null;
  sent: boolean;
}

export interface ExternalFolderNavigationDetails {
  isSameDocument?: boolean;
  isMainFrame?: boolean;
}

export interface ExternalFolderTargetWebContents {
  isLoading(): boolean;
  isLoadingMainFrame?: () => boolean;
  send(channel: string, payload: ExternalFolderDeliveryPayload): void;
  on(
    event: 'did-start-navigation',
    listener: (details: ExternalFolderNavigationDetails, url: string, isInPlace: boolean, isMainFrame: boolean) => void,
  ): unknown;
  on(event: 'did-finish-load', listener: () => void): unknown;
  on(event: 'did-stop-loading', listener: () => void): unknown;
}

export interface ExternalFolderTargetWindow {
  isDestroyed(): boolean;
  webContents: ExternalFolderTargetWebContents;
}

export class ExternalFolderDeliveryQueue {
  private readonly pending: PendingExternalFolder[] = [];
  private nextId = 1;
  private deliveryState: DeliveryState = initialDeliveryState();

  constructor(
    private readonly onDuplicate?: (folder: string, reason: DeliveryDecision['reason'], elapsedMs?: number) => void,
  ) {}

  get size(): number {
    return this.pending.length;
  }

  enqueue(folder: string, source: ExternalFolderSource | null): void {
    this.pending.push({ id: this.nextId++, folder, source, sent: false });
  }

  flush(send: (delivery: ExternalFolderDeliveryPayload) => void): void {
    for (const next of [...this.pending]) {
      if (next.sent) continue;
      if (this.deliver(next, send) === 'failed') break;
    }
  }

  replayPending(send: (delivery: ExternalFolderDeliveryPayload) => void): void {
    for (const next of [...this.pending]) {
      if (this.deliver(next, send) === 'failed') break;
    }
  }

  private deliver(next: PendingExternalFolder, send: (delivery: ExternalFolderDeliveryPayload) => void): 'sent' | 'suppressed' | 'failed' {
    if (next.sent) {
      try {
        send({ id: next.id, folder: next.folder });
        return 'sent';
      } catch {
        return 'failed';
      }
    }
    const now = Date.now();
    const decision = decideExternalFolderDelivery(this.deliveryState, { folder: next.folder, source: next.source }, now);
    if (!decision.deliver) {
      this.remove(next.id);
      try {
        this.onDuplicate?.(next.folder, decision.reason, this.deliveryState.at > 0 ? now - this.deliveryState.at : undefined);
      } catch {
        // 日志/通知失败不改变投递事务。
      }
      return 'suppressed';
    }
    try {
      send({ id: next.id, folder: next.folder });
      this.deliveryState = decision.state;
      next.sent = true;
      return 'sent';
    } catch {
      return 'failed';
    }
  }

  ack(id: number): boolean {
    if (!Number.isInteger(id)) return false;
    return this.remove(id);
  }

  private remove(id: number): boolean {
    const index = this.pending.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.pending.splice(index, 1);
    return true;
  }
}

/**
 * 主窗口与外部文件夹投递队列的协调器。
 *
 * 为什么不能只监听 `did-finish-load`：Electron 44 下 `did-finish-load` 触发时（含其
 * `queueMicrotask` 内），`webContents.isLoading()` 与 `isLoadingMainFrame()` 仍为 `true`，
 * 要到随后的 `did-stop-loading` 前夕才变为 `false`。只靠 `did-finish-load` 调
 * `replayPending` 会被 `isLoading` 守卫永久短路，导致冷启动传入的 cwd 从不被投递。
 * 因此同时跟踪主框架是否完成过本轮加载（`did-finish-load` 置位、`did-start-navigation`
 * 主框架跨文档跳转复位）并挂接 `did-stop-loading` 在加载真正收口后统一重放。
 */
export class ExternalFolderWindowDelivery {
  private pendingShow = false;
  private readonly mainFrameLoadedByWindow = new WeakMap<ExternalFolderTargetWindow, boolean>();

  constructor(
    private readonly queue: ExternalFolderDeliveryQueue,
    private readonly opts: {
      getWindow: () => ExternalFolderTargetWindow | undefined;
      showWindow: () => void;
      sendDelivery: (win: ExternalFolderTargetWindow, delivery: ExternalFolderDeliveryPayload) => void;
    },
  ) {}

  enqueue(folder: string, source: ExternalFolderSource | null): void {
    this.queue.enqueue(folder, source);
  }

  attachWindow(win: ExternalFolderTargetWindow): void {
    if (this.mainFrameLoadedByWindow.has(win)) return;
    this.mainFrameLoadedByWindow.set(win, false);
    const replayForWindow = (): void => {
      if (this.opts.getWindow() === win && (this.queue.size > 0 || this.pendingShow)) {
        this.deliverPending('replay');
      }
    };
    win.webContents.on('did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
      const mainFrame = typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : Boolean(isMainFrame);
      const sameDoc = typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : Boolean(isInPlace);
      if (mainFrame && !sameDoc) {
        this.mainFrameLoadedByWindow.set(win, false);
      }
    });
    win.webContents.on('did-finish-load', () => {
      this.mainFrameLoadedByWindow.set(win, true);
      queueMicrotask(replayForWindow);
    });
    win.webContents.on('did-stop-loading', replayForWindow);
  }

  queueOrSend(folder: string, source: ExternalFolderSource | null = null): void {
    const win = this.opts.getWindow();
    const ready = this.isWindowReady(win);
    if (win && !win.isDestroyed() && !ready) this.pendingShow = true;
    this.queue.enqueue(folder, source);
    if (!ready) return;
    this.opts.showWindow();
    this.deliverPending('flush');
  }

  ack(sender: unknown, id: unknown): boolean {
    const win = this.opts.getWindow();
    if (!win || win.isDestroyed() || sender !== win.webContents) return false;
    return typeof id === 'number' ? this.queue.ack(id) : false;
  }

  private isWindowReady(win: ExternalFolderTargetWindow | undefined): win is ExternalFolderTargetWindow {
    if (!win || win.isDestroyed()) return false;
    const wc = win.webContents;
    const loading = typeof wc.isLoadingMainFrame === 'function' ? wc.isLoadingMainFrame() : wc.isLoading();
    if (loading) return false;
    return this.mainFrameLoadedByWindow.get(win) ?? true;
  }

  private deliverPending(mode: 'flush' | 'replay'): void {
    const win = this.opts.getWindow();
    if (!this.isWindowReady(win)) return;
    if (this.pendingShow) {
      this.pendingShow = false;
      this.opts.showWindow();
    }
    const send = (delivery: ExternalFolderDeliveryPayload): void => {
      if (!win.isDestroyed()) this.opts.sendDelivery(win, delivery);
    };
    if (mode === 'flush') this.queue.flush(send);
    else this.queue.replayPending(send);
  }
}

