/**
 * TerminalService — 面板内嵌终端的后端，基于 @lydell/node-pty 的真 PTY
 * （Windows ConPTY）。预编译 N-API 二进制，Electron 33 免 rebuild 直接加载。
 *
 * 每个会话对应一个常驻 PTY（Windows: PowerShell；其它: bash/zsh），
 * cwd = 会话工作目录；真 TTY 支持颜色 / 光标定位 / TUI(vim/htop) / resize。
 * stdin 收 renderer 键入，输出流回 renderer。按会话 id 复用（切会话保留
 * 终端）；cwd 变化或进程退出则重建；app 退出或会话删除时 kill。
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import type { WebContents } from 'electron';
import * as pty from '@lydell/node-pty';
import type { IPty } from '@lydell/node-pty';

import { IPC } from '@shared/ipc';
import { log } from '../log/logger';
import { isolateLinuxChildProcess } from '../platform/linuxChildIsolation';
import { resolveShellProfile } from '../platform/shellProfile';
import {
  REMOTE_TERMINAL_PREFIX,
  type TerminalAgentEntry,
  type TerminalAgentEvent,
  type TerminalAgentEventListener,
  type TerminalAgentHost,
  type TerminalAgentEvictedEvent,
} from './terminalAgentTypes';

export type {
  TerminalAgentCreatedEvent,
  TerminalAgentDataEvent,
  TerminalAgentDisposedEvent,
  TerminalAgentEntry,
  TerminalAgentEvent,
  TerminalAgentEventListener,
  TerminalAgentEvictedEvent,
  TerminalAgentExitEvent,
  TerminalAgentHost,
  TerminalAgentStatus,
} from './terminalAgentTypes';
export { REMOTE_TERMINAL_PREFIX } from './terminalAgentTypes';

/** 每个会话保留的原始输出回放缓存上限（字符数）。
 *  renderer 重挂载（HMR / 切会话 / 刷新）时 xterm 缓冲清零，而后端 PTY 保活，
 *  新 xterm 只能靠回放重建滚动历史；容量对齐前端 scrollback=50000 行典型体量。 */
const REPLAY_CAP = 4_000_000;
const MAX_EXITED_REPLAYS = 64;

interface TermSession {
  proc: IPty;
  cwd: string;
  /** 原始 ANSI 输出流的截尾缓存，create 时原样返回给新 xterm 重放解析。 */
  replay: string;
  /** 所属会话 id（桌面 tab 由渲染层建档时带入；远程终端不入此字段 ——
   *  remote:<sessionId> key 自带归属）。手机端「只读查看桌面终端」按它分组。 */
  owner?: string;
  /** 真实 spawn 时单调生成的终端代次；同 cwd 幂等 create 不换。 */
  incarnation: number;
  /** 最近一次输出时间（ms epoch）；只由当前 proc 的 onData 更新。 */
  lastOutputAt?: number;
}

interface ExitedTerminalRecord {
  cwd: string;
  initialCwd: string;
  replay: string;
  owner?: string;
  incarnation: number;
  shellExitCode: number;
  lastOutputAt?: number;
}

/** 每个会话一个常驻 PTY 的后端服务（shell 策略见 `platform/shellProfile`）。 */
export class TerminalService implements TerminalAgentHost {
  private readonly sessions = new Map<string, TermSession>();
  /** 进程自然退出后按 id 保留带退出摘要的最近输出（同 cwd 重建时接续显示历史；dispose/切 cwd/超上限按插入序 FIFO 清理）。 */
  private readonly exitedReplays = new Map<string, ExitedTerminalRecord>();
  private target: WebContents | undefined;
  /** 远程终端 tap（RemoteService 注入）：所有 PTY 输出原样旁路一份，
   *  由订阅方按 key 前缀过滤（桌面 tab = uuid，远程 = remote:<sessionId>）。 */
  private remoteTap: ((id: string, data: string) => void) | undefined;
  /** Agent 只读观察订阅，与 remoteTap 完全独立、互不覆盖。 */
  private readonly agentListeners = new Set<TerminalAgentEventListener>();
  private nextIncarnation = 1;

  attach(target: WebContents): void {
    this.target = target;
  }

  setRemoteTap(tap: ((id: string, data: string) => void) | undefined): void {
    this.remoteTap = tap;
  }

  subscribeAgent(listener: TerminalAgentEventListener): () => void {
    this.agentListeners.add(listener);
    return () => {
      this.agentListeners.delete(listener);
    };
  }

  /** 确保会话终端存在（幂等）；cwd 变化、owner 冲突或进程已死则重建。
   *  返回回放缓存（原始输出截尾），供新挂载的 xterm 重建滚动历史。
   *  owner = 所属会话 id（仅桌面 tab 建档时传入；无冲突时补登不覆盖）。 */
  create(id: string, cwd: string, owner?: string): string {
    const existing = this.sessions.get(id);
    if (existing && existing.cwd === cwd) {
      const ownerConflict = !!owner && !!existing.owner && existing.owner !== owner;
      if (!ownerConflict) {
        if (owner && !existing.owner) existing.owner = owner;
        return existing.replay;
      }
    }
    const rebuildingLive = !!existing;
    const prevExited = rebuildingLive ? undefined : this.exitedReplays.get(id);
    const continuedHistory =
      !!prevExited &&
      prevExited.cwd === cwd &&
      (!prevExited.owner || prevExited.owner === owner);
    const initialReplay = continuedHistory && prevExited ? prevExited.replay : '';
    const effectiveOwner = owner || (continuedHistory ? prevExited?.owner : undefined);

    const shell = resolveShellProfile();
    let proc: IPty;
    try {
      proc = pty.spawn(shell.command, shell.args, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd:
        cwd && existsSync(cwd)
          ? cwd
          : process.env.USERPROFILE || (existsSync(homedir()) ? homedir() : process.cwd()),
        env: process.env as Record<string, string>,
      });
    } catch (err) {
      log.error('terminal', 'pty spawn failed', { id, cwd, command: shell.command }, err);
      throw err;
    }

    const incarnation = this.nextIncarnation++;
    if (rebuildingLive) {
      this.dispose(id);
    } else {
      this.exitedReplays.delete(id);
    }

    const session: TermSession = {
      proc,
      cwd,
      replay: initialReplay,
      ...(effectiveOwner ? { owner: effectiveOwner } : {}),
      incarnation,
    };
    this.sessions.set(id, session);

    proc.onData((d) => {
      const s = this.sessions.get(id);
      if (!s || s.proc !== proc) return;
      s.replay = (s.replay + d).slice(-REPLAY_CAP);
      s.lastOutputAt = Date.now();
      this.emit(id, d);
      this.emitAgent({
        type: 'data',
        id,
        incarnation: s.incarnation,
        data: d,
        ...(s.owner ? { owner: s.owner } : {}),
      });
    });
    proc.onExit(({ exitCode }) => {
      const s = this.sessions.get(id);
      if (!s || s.proc !== proc) return;
      const banner = `\r\n\x1b[90m[shell exited: ${exitCode}]\x1b[0m\r\n`;
      const finalReplay = (s.replay + banner).slice(-REPLAY_CAP);
      this.sessions.delete(id);
      this.exitedReplays.delete(id);
      const record: ExitedTerminalRecord = {
        cwd: s.cwd,
        initialCwd: s.cwd,
        replay: finalReplay,
        ...(s.owner ? { owner: s.owner } : {}),
        incarnation: s.incarnation,
        shellExitCode: exitCode,
        ...(s.lastOutputAt !== undefined ? { lastOutputAt: s.lastOutputAt } : {}),
      };
      this.exitedReplays.set(id, record);

      const evicted: TerminalAgentEvictedEvent[] = [];
      while (this.exitedReplays.size > MAX_EXITED_REPLAYS) {
        const oldest = this.exitedReplays.keys().next().value;
        if (oldest === undefined) break;
        const old = this.exitedReplays.get(oldest);
        this.exitedReplays.delete(oldest);
        if (old) {
          evicted.push({
            type: 'evicted',
            id: oldest,
            incarnation: old.incarnation,
            ...(old.owner ? { owner: old.owner } : {}),
          });
        }
      }

      this.emitAgent({
        type: 'exit',
        id,
        incarnation: s.incarnation,
        shellExitCode: exitCode,
        ...(s.owner ? { owner: s.owner } : {}),
        ...(s.lastOutputAt !== undefined ? { lastOutputAt: s.lastOutputAt } : {}),
      });
      for (const event of evicted) this.emitAgent(event);
      this.emit(id, banner);
      log.info('terminal', 'shell exited', { id, exitCode });
    });

    if (proc.pid) {
      void isolateLinuxChildProcess({ pid: proc.pid, kind: 'terminal', tag: 'terminal' });
    }
    log.info('terminal', 'shell created', { id, cwd, command: shell.command });
    this.emitAgent({
      type: 'created',
      id,
      incarnation,
      initialCwd: cwd,
      ...(effectiveOwner ? { owner: effectiveOwner } : {}),
      continuedHistory,
    });
    return initialReplay;
  }

  /** PTY 是否存活（attach 校验/对账用）。 */
  has(id: string): boolean {
    return this.sessions.has(id);
  }

  /** 读回放缓存（attach 只读查看时重建手机端滚动历史）；不存在返回 undefined。 */
  replayOf(id: string): string | undefined {
    return this.sessions.get(id)?.replay;
  }

  /** 读归属会话 id（attach 归属校验用）；不存在/未登记返回 undefined。 */
  ownerOf(id: string): string | undefined {
    return this.sessions.get(id)?.owner;
  }

  /** 按归属会话列出桌面终端（手机端「只读查看」候选清单；远程终端无 owner 天然排除）。 */
  listByOwner(owner: string): { id: string; cwd: string }[] {
    const out: { id: string; cwd: string }[] = [];
    for (const [id, s] of this.sessions) {
      if (s.owner === owner) out.push({ id, cwd: s.cwd });
    }
    return out;
  }

  /** Agent 专用 metadata：live + exited，exact owner，排除 remote:。 */
  listAgentTerminals(owner: string): TerminalAgentEntry[] {
    const out: TerminalAgentEntry[] = [];
    for (const [id, s] of this.sessions) {
      if (s.owner !== owner || id.startsWith(REMOTE_TERMINAL_PREFIX)) continue;
      out.push(this.liveAgentEntry(id, s));
    }
    for (const [id, e] of this.exitedReplays) {
      if (e.owner !== owner || id.startsWith(REMOTE_TERMINAL_PREFIX)) continue;
      out.push(this.exitedAgentEntry(id, e));
    }
    return out;
  }

  /** Agent 专用单终端 metadata：exact owner，排除 remote:；不存在/他人/远程返回 undefined。 */
  agentTerminalForOwner(owner: string, id: string): TerminalAgentEntry | undefined {
    if (id.startsWith(REMOTE_TERMINAL_PREFIX)) return undefined;
    const live = this.sessions.get(id);
    if (live) return live.owner === owner ? this.liveAgentEntry(id, live) : undefined;
    const exited = this.exitedReplays.get(id);
    if (exited) return exited.owner === owner ? this.exitedAgentEntry(id, exited) : undefined;
    return undefined;
  }

  /** renderer 键入 → PTY。 */
  input(id: string, data: string): void {
    this.sessions.get(id)?.proc.write(data);
  }

  /** xterm fit → PTY resize（真 TTY 才能让 TUI 正确重排）。 */
  resize(id: string, cols: number, rows: number): void {
    const s = this.sessions.get(id);
    if (!s || cols < 1 || rows < 1) return;
    try {
      s.proc.resize(cols, rows);
    } catch {
      /* 进程可能已退出 — 忽略 */
    }
  }

  dispose(id: string): void {
    const exited = this.exitedReplays.get(id);
    this.exitedReplays.delete(id);
    const s = this.sessions.get(id);
    if (!s) {
      if (exited) {
        this.emitAgent({
          type: 'disposed',
          id,
          incarnation: exited.incarnation,
          ...(exited.owner ? { owner: exited.owner } : {}),
        });
      }
      return;
    }
    this.sessions.delete(id);
    try {
      s.proc.kill();
    } catch {
      /* already dead */
    }
    this.emitAgent({
      type: 'disposed',
      id,
      incarnation: s.incarnation,
      ...(s.owner ? { owner: s.owner } : {}),
    });
  }

  /** 按谓词回收 PTY（远程对账：会话删除后回收 remote:<sessionId> 残留）。
   *  返回被回收的 key 列表（日志摘要用）。 */
  disposeWhere(pred: (id: string) => boolean): string[] {
    const removed: string[] = [];
    const seen = new Set<string>([...this.sessions.keys(), ...this.exitedReplays.keys()]);
    for (const id of seen) {
      if (!pred(id)) continue;
      this.dispose(id);
      removed.push(id);
    }
    return removed;
  }

  /** 按 exact owner 回收桌面 live + exited，并精确回收 remote:<owner>（其他 remote 不动）。 */
  disposeByOwner(owner: string): string[] {
    const remoteId = `${REMOTE_TERMINAL_PREFIX}${owner}`;
    const ids = new Set<string>();
    for (const [id, s] of this.sessions) {
      if (id.startsWith(REMOTE_TERMINAL_PREFIX)) {
        if (id === remoteId) ids.add(id);
      } else if (s.owner === owner) {
        ids.add(id);
      }
    }
    for (const [id, e] of this.exitedReplays) {
      if (id.startsWith(REMOTE_TERMINAL_PREFIX)) {
        if (id === remoteId) ids.add(id);
      } else if (e.owner === owner) {
        ids.add(id);
      }
    }
    const removed: string[] = [];
    for (const id of ids) {
      this.dispose(id);
      removed.push(id);
    }
    return removed;
  }

  disposeAll(): void {
    const ids = new Set<string>([...this.sessions.keys(), ...this.exitedReplays.keys()]);
    for (const id of ids) this.dispose(id);
    this.exitedReplays.clear();
  }

  private liveAgentEntry(id: string, s: TermSession): TerminalAgentEntry {
    return {
      terminalId: id,
      initialCwd: s.cwd,
      status: 'running',
      incarnation: s.incarnation,
      ...(s.lastOutputAt !== undefined ? { lastOutputAt: s.lastOutputAt } : {}),
    };
  }

  private exitedAgentEntry(id: string, e: ExitedTerminalRecord): TerminalAgentEntry {
    return {
      terminalId: id,
      initialCwd: e.initialCwd,
      status: 'exited',
      incarnation: e.incarnation,
      shellExitCode: e.shellExitCode,
      ...(e.lastOutputAt !== undefined ? { lastOutputAt: e.lastOutputAt } : {}),
    };
  }

  private emit(id: string, data: string): void {
    if (this.target && !this.target.isDestroyed()) {
      this.target.send(IPC.terminalData, { id, data });
    }
    this.remoteTap?.(id, data);
  }

  private emitAgent(event: TerminalAgentEvent): void {
    for (const listener of [...this.agentListeners]) {
      try {
        listener(event);
      } catch (err) {
        log.error('terminal', 'agent listener failed', { id: event.id, type: event.type }, err);
      }
    }
  }
}
