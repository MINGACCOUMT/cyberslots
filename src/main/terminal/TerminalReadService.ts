/**
 * TerminalReadService — Agent 只读终端的即时 list/read 服务。
 *
 * 订阅 TerminalService 的独立 Agent 观察事件，按 id + incarnation 维护
 * ANSI 文本投影状态；不解析 raw replay、不创建/操作 PTY、无 wait/waiter。
 */

import {
  parseTerminalReadArgs,
  TERMINAL_MCP_TAIL_LINES_DEFAULT,
  type TerminalMcpErrorCode,
  type TerminalMcpErrorResult,
  type TerminalMcpListResult,
  type TerminalMcpReadOutcome,
  type TerminalMcpReadResult,
} from './terminalMcpProtocol';
import {
  encodeTerminalCursor,
  normalizeBudget,
  parseTerminalCursor,
  TerminalAnsiProjector,
  TerminalTextBuffer,
  TERMINAL_TEXT_DEFAULT_BUDGET_CHARS,
  type TerminalCursor,
} from './terminalText';
import {
  REMOTE_TERMINAL_PREFIX,
  type TerminalAgentEntry,
  type TerminalAgentEvent,
  type TerminalAgentHost,
} from './terminalAgentTypes';
export const TERMINAL_READ_GLOBAL_BUDGET_CHARS = 2_000_000;

export interface TerminalReadServiceOptions {
  perTerminalBudgetChars?: number;
  globalBudgetChars?: number;
}

interface ProjectionState {
  terminalId: string;
  incarnation: number;
  buffer: TerminalTextBuffer;
  projector: TerminalAnsiProjector;
  status: 'running' | 'exited';
}

function errorResult(
  code: TerminalMcpErrorCode,
  error: string,
  candidates?: TerminalAgentEntry[],
): TerminalMcpErrorResult {
  return {
    ok: false,
    code,
    error,
    ...(candidates ? { candidates } : {}),
  };
}

export class TerminalReadService {
  private readonly states = new Map<string, ProjectionState>();
  private readonly lru = new Map<string, true>();
  private totalRetained = 0;
  private unsubscribe: (() => void) | undefined;
  private disposed = false;
  private readonly perTerminalBudgetChars: number;
  private readonly globalBudgetChars: number;

  constructor(
    private readonly host: TerminalAgentHost,
    options: TerminalReadServiceOptions = {},
  ) {
    this.perTerminalBudgetChars = normalizeBudget(
      options.perTerminalBudgetChars,
      TERMINAL_TEXT_DEFAULT_BUDGET_CHARS,
    );
    this.globalBudgetChars = normalizeBudget(
      options.globalBudgetChars,
      TERMINAL_READ_GLOBAL_BUDGET_CHARS,
    );
    this.unsubscribe = host.subscribeAgent((event) => this.handleAgentEvent(event));
  }

  get retainedChars(): number {
    return this.totalRetained;
  }

  get projectionCount(): number {
    return this.states.size;
  }

  list(sessionId: string): TerminalMcpListResult {
    const terminals = this.host
      .listAgentTerminals(sessionId)
      .filter((entry) => !entry.terminalId.startsWith(REMOTE_TERMINAL_PREFIX));
    return { terminals };
  }

  read(sessionId: string, rawArgs: unknown): TerminalMcpReadOutcome {
    const parsedArgs = parseTerminalReadArgs(rawArgs);
    if (!parsedArgs.ok) return errorResult('INVALID_ARGS', parsedArgs.error);
    const args = parsedArgs;

    let metadata: TerminalAgentEntry;
    if (args.terminalId !== undefined) {
      const terminals = this.visibleTerminals(sessionId);
      const found = args.terminalId.startsWith(REMOTE_TERMINAL_PREFIX)
        ? undefined
        : this.host.agentTerminalForOwner(sessionId, args.terminalId);
      if (!found || found.terminalId.startsWith(REMOTE_TERMINAL_PREFIX)) {
        return errorResult(
          'NOT_FOUND',
          terminals.length > 0
            ? 'terminal not found in this session; choose terminalId from candidates or omit terminalId if only one terminal is open; do not guess'
            : 'terminal not found in this session; omit terminalId if only one terminal is open or call terminal_list; do not guess',
          terminals.length > 0 ? terminals : undefined,
        );
      }
      metadata = found;
    } else {
      const terminals = this.visibleTerminals(sessionId);
      if (terminals.length === 0) {
        return errorResult('NO_TERMINAL', 'no terminal is open in this session');
      }
      if (terminals.length > 1) {
        return errorResult(
          'AMBIGUOUS_TERMINAL',
          'multiple terminals are open; specify terminalId',
          terminals,
        );
      }
      const only = terminals[0];
      if (!only) return errorResult('NO_TERMINAL', 'no terminal is open in this session');
      metadata = only;
    }

    const state = this.ensureState(metadata);
    this.touch(metadata.terminalId);
    const maxChars = args.maxChars;

    let rebuilt = false;
    let overflow = false;
    let slice: { text: string; nextCursor: TerminalCursor; truncated: boolean };

    if (args.after !== undefined) {
      const cursor = parseTerminalCursor(args.after);
      if (!cursor) {
        return errorResult(
          'INVALID_CURSOR',
          'Invalid cursor. Reuse the returned nextCursor verbatim (do not edit it), or omit after and use tailLines to read the tail.',
        );
      }
      if (cursor.incarnation !== metadata.incarnation) {
        rebuilt = true;
        const outcome = state.buffer.readAfter(state.buffer.oldestCursor, maxChars);
        if (!outcome.ok) {
          return errorResult(
            outcome.code === 'CURSOR_OUT_OF_RANGE' ? 'CURSOR_OUT_OF_RANGE' : 'INVALID_CURSOR',
            'Invalid cursor. Reuse the returned nextCursor verbatim (do not edit it), or omit after and use tailLines to read the tail.',
          );
        }
        slice = {
          text: outcome.text,
          nextCursor: outcome.nextCursor,
          truncated: outcome.truncated,
        };
        overflow = outcome.overflow;
      } else {
        const outcome = state.buffer.readAfter(cursor, maxChars);
        if (!outcome.ok) {
          return errorResult(
            outcome.code === 'CURSOR_OUT_OF_RANGE' ? 'CURSOR_OUT_OF_RANGE' : 'INVALID_CURSOR',
            'Invalid cursor. Reuse the returned nextCursor verbatim (do not edit it), or omit after and use tailLines to read the tail.',
          );
        }
        slice = {
          text: outcome.text,
          nextCursor: outcome.nextCursor,
          truncated: outcome.truncated,
        };
        overflow = outcome.overflow;
      }
    } else {
      const tailLines = args.tailLines ?? TERMINAL_MCP_TAIL_LINES_DEFAULT;
      const tail = state.buffer.readTail(tailLines, maxChars);
      slice = {
        text: tail.text,
        nextCursor: tail.nextCursor,
        truncated: tail.truncated,
      };
    }

    const result: TerminalMcpReadResult = {
      terminalId: metadata.terminalId,
      initialCwd: metadata.initialCwd,
      text: slice.text,
      nextCursor: encodeTerminalCursor(slice.nextCursor),
      incarnation: metadata.incarnation,
      status: metadata.status,
      truncated: slice.truncated,
      overflow,
      historyAvailable: state.buffer.historyAvailable,
      degraded: state.buffer.degraded,
      oldestCursor: encodeTerminalCursor(state.buffer.oldestCursor),
      ...(rebuilt ? { rebuilt: true } : {}),
      ...(metadata.shellExitCode !== undefined ? { shellExitCode: metadata.shellExitCode } : {}),
    };
    return result;
  }

  private visibleTerminals(sessionId: string): TerminalAgentEntry[] {
    return this.host
      .listAgentTerminals(sessionId)
      .filter((entry) => !entry.terminalId.startsWith(REMOTE_TERMINAL_PREFIX));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = undefined;
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {
        /* ignore unsubscribe failure */
      }
    }
    this.states.clear();
    this.lru.clear();
    this.totalRetained = 0;
  }

  private handleAgentEvent(event: TerminalAgentEvent): void {
    if (this.disposed) return;
    if (event.id.startsWith(REMOTE_TERMINAL_PREFIX)) return;

    if (event.type === 'created') {
      this.onCreated(event);
      return;
    }
    if (event.type === 'data') {
      this.onData(event);
      return;
    }
    if (event.type === 'exit') {
      this.onExit(event);
      return;
    }
    this.removeState(event.id, event.incarnation);
  }

  private onCreated(event: Extract<TerminalAgentEvent, { type: 'created' }>): void {
    const existing = this.states.get(event.id);
    if (existing && existing.incarnation === event.incarnation) return;
    const oldRetained = existing?.buffer.retainedChars ?? 0;

    let buffer: TerminalTextBuffer;
    if (event.continuedHistory) {
      if (existing) {
        buffer = TerminalTextBuffer.carryOver(existing.buffer, event.incarnation, {
          maxChars: this.perTerminalBudgetChars,
        });
      } else {
        buffer = new TerminalTextBuffer(event.incarnation, {
          maxChars: this.perTerminalBudgetChars,
          historyAvailable: false,
        });
      }
    } else {
      buffer = new TerminalTextBuffer(event.incarnation, {
        maxChars: this.perTerminalBudgetChars,
        historyAvailable: true,
      });
    }

    const state: ProjectionState = {
      terminalId: event.id,
      incarnation: event.incarnation,
      buffer,
      projector: new TerminalAnsiProjector(),
      status: 'running',
    };
    this.states.set(event.id, state);
    this.totalRetained += buffer.retainedChars - oldRetained;
    this.touch(event.id);
    this.enforceGlobalBudget();
  }

  private onData(event: Extract<TerminalAgentEvent, { type: 'data' }>): void {
    const state = this.states.get(event.id);
    if (!state || state.incarnation !== event.incarnation || state.status !== 'running') return;
    const before = state.buffer.retainedChars;
    const projected = state.projector.feed(event.data);
    if (state.projector.degraded) state.buffer.markDegraded();
    if (projected) state.buffer.append(projected);
    this.totalRetained += state.buffer.retainedChars - before;
    this.touch(event.id);
    this.enforceGlobalBudget();
  }

  private onExit(event: Extract<TerminalAgentEvent, { type: 'exit' }>): void {
    const state = this.states.get(event.id);
    if (!state || state.incarnation !== event.incarnation) return;
    const before = state.buffer.retainedChars;
    const pending = state.projector.flush();
    if (state.projector.degraded) state.buffer.markDegraded();
    if (pending) state.buffer.append(pending);
    state.status = 'exited';
    this.totalRetained += state.buffer.retainedChars - before;
    this.touch(event.id);
    this.enforceGlobalBudget();
  }

  private ensureState(metadata: TerminalAgentEntry): ProjectionState {
    const existing = this.states.get(metadata.terminalId);
    if (existing && existing.incarnation === metadata.incarnation) return existing;
    const oldRetained = existing?.buffer.retainedChars ?? 0;
    if (existing) {
      this.totalRetained -= oldRetained;
      this.lru.delete(metadata.terminalId);
    }
    const state: ProjectionState = {
      terminalId: metadata.terminalId,
      incarnation: metadata.incarnation,
      buffer: new TerminalTextBuffer(metadata.incarnation, {
        maxChars: this.perTerminalBudgetChars,
        historyAvailable: false,
      }),
      projector: new TerminalAnsiProjector(),
      status: metadata.status,
    };
    this.states.set(metadata.terminalId, state);
    this.totalRetained += state.buffer.retainedChars;
    this.touch(metadata.terminalId);
    return state;
  }

  private removeState(id: string, incarnation: number): void {
    const state = this.states.get(id);
    if (!state || state.incarnation !== incarnation) return;
    this.totalRetained -= state.buffer.retainedChars;
    this.states.delete(id);
    this.lru.delete(id);
  }

  private touch(id: string): void {
    this.lru.delete(id);
    this.lru.set(id, true);
  }

  private enforceGlobalBudget(): void {
    let guard = this.states.size + 1;
    while (this.totalRetained > this.globalBudgetChars && guard > 0) {
      guard--;
      let victim: ProjectionState | undefined;
      for (const id of this.lru.keys()) {
        const state = this.states.get(id);
        if (state && state.buffer.retainedChars > 0) {
          victim = state;
          break;
        }
      }
      if (!victim) break;
      const before = victim.buffer.retainedChars;
      victim.buffer.clearRetained();
      this.totalRetained -= before;
    }
    if (this.totalRetained < 0) this.totalRetained = 0;
  }
}
