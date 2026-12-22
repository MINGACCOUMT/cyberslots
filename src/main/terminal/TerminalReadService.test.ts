import { describe, expect, it, vi } from 'vitest';

import { encodeTerminalCursor, parseTerminalCursor } from './terminalText';
import {
  isTerminalMcpErrorResult,
  type TerminalMcpListEntry,
  type TerminalMcpReadArgs,
  type TerminalMcpReadResult,
} from './terminalMcpProtocol';
import {
  TerminalReadService,
  type TerminalReadServiceOptions,
} from './TerminalReadService';
import type {
  TerminalAgentEvent,
  TerminalAgentHost,
  TerminalAgentEventListener,
} from './terminalAgentTypes';

interface FakeTerminalRecord {
  owner: string;
  entry: TerminalMcpListEntry;
}

class FakeReadHost implements TerminalAgentHost {
  private readonly terminals = new Map<string, FakeTerminalRecord>();
  private readonly listeners = new Set<TerminalAgentEventListener>();
  unsubscribeCalls = 0;
  readonly create = vi.fn();
  readonly input = vi.fn();
  readonly resize = vi.fn();
  readonly disposeTerminal = vi.fn();

  set(owner: string, entry: TerminalMcpListEntry): void {
    this.terminals.set(entry.terminalId, { owner, entry: { ...entry } });
  }

  get(owner: string, id: string): TerminalMcpListEntry | undefined {
    const record = this.terminals.get(id);
    if (!record || record.owner !== owner) return undefined;
    return { ...record.entry };
  }

  listAgentTerminals(owner: string): TerminalMcpListEntry[] {
    const out: TerminalMcpListEntry[] = [];
    for (const record of this.terminals.values()) {
      if (record.owner === owner) out.push({ ...record.entry });
    }
    return out;
  }

  agentTerminalForOwner(owner: string, id: string): TerminalMcpListEntry | undefined {
    return this.get(owner, id);
  }

  subscribeAgent(listener: TerminalAgentEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.unsubscribeCalls++;
    };
  }

  emit(event: TerminalAgentEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function makeEntry(
  terminalId: string,
  overrides: Partial<TerminalMcpListEntry> = {},
): TerminalMcpListEntry {
  return {
    terminalId,
    initialCwd: '/work',
    status: 'running',
    incarnation: 1,
    ...overrides,
  };
}

function createTerminal(
  host: FakeReadHost,
  owner: string,
  id: string,
  incarnation: number,
  options?: { continuedHistory?: boolean; initialCwd?: string },
): void {
  const initialCwd = options?.initialCwd ?? '/work';
  host.set(owner, makeEntry(id, { incarnation, initialCwd }));
  host.emit({
    type: 'created',
    id,
    incarnation,
    initialCwd,
    owner,
    continuedHistory: options?.continuedHistory ?? false,
  });
}

function sendData(host: FakeReadHost, id: string, incarnation: number, data: string, owner?: string): void {
  host.emit({
    type: 'data',
    id,
    incarnation,
    data,
    ...(owner ? { owner } : {}),
  });
}

function exitTerminal(
  host: FakeReadHost,
  owner: string,
  id: string,
  incarnation: number,
  shellExitCode: number,
  extras?: { lastOutputAt?: number },
): void {
  const current = host.get(owner, id);
  host.set(
    owner,
    makeEntry(id, {
      ...(current ?? {}),
      incarnation,
      status: 'exited',
      shellExitCode,
      ...(extras?.lastOutputAt !== undefined ? { lastOutputAt: extras.lastOutputAt } : {}),
    }),
  );
  host.emit({
    type: 'exit',
    id,
    incarnation,
    shellExitCode,
    owner,
    ...(extras?.lastOutputAt !== undefined ? { lastOutputAt: extras.lastOutputAt } : {}),
  });
}

function readOk(
  service: TerminalReadService,
  sessionId: string,
  args: TerminalMcpReadArgs,
): TerminalMcpReadResult {
  const result = service.read(sessionId, args);
  expect(isTerminalMcpErrorResult(result)).toBe(false);
  if (isTerminalMcpErrorResult(result)) throw new Error(result.error);
  return result;
}

function makeService(
  host: FakeReadHost,
  options?: TerminalReadServiceOptions,
): TerminalReadService {
  return new TerminalReadService(host, options);
}

describe('TerminalReadService list / target resolution', () => {
  it('lists Agent metadata from host and filters remote ids', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    host.set('s1', makeEntry('t1', { incarnation: 2, lastOutputAt: 42 }));
    host.set('s1', makeEntry('remote:s2', { incarnation: 3 }));

    expect(service.list('s1')).toEqual({
      terminals: [
        {
          terminalId: 't1',
          initialCwd: '/work',
          status: 'running',
          incarnation: 2,
          lastOutputAt: 42,
        },
      ],
    });
    expect(service.list('nobody')).toEqual({ terminals: [] });
  });

  it('resolves explicit/single/zero/multiple targets, enforces owner, and returns typed errors without touching PTY', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    createTerminal(host, 's1', 't2', 2);
    createTerminal(host, 's2', 't3', 3);
    host.set('s1', makeEntry('remote:x', { incarnation: 9 }));

    const ambiguous = service.read('s1', { maxChars: 100 });
    expect(ambiguous).toMatchObject({ ok: false, code: 'AMBIGUOUS_TERMINAL' });
    if (isTerminalMcpErrorResult(ambiguous)) {
      expect(ambiguous.candidates?.map((c) => c.terminalId)).toEqual(['t1', 't2']);
    }

    expect(readOk(service, 's1', { terminalId: 't1', maxChars: 100 })).toMatchObject({
      incarnation: 1,
      status: 'running',
    });
    expect(readOk(service, 's2', { maxChars: 100 })).toMatchObject({ incarnation: 3 });
    expect(service.read('s3', { maxChars: 100 })).toMatchObject({
      ok: false,
      code: 'NO_TERMINAL',
    });
    const wrongOwner = service.read('s2', { terminalId: 't1', maxChars: 100 });
    expect(wrongOwner).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    if (isTerminalMcpErrorResult(wrongOwner)) {
      expect(wrongOwner.candidates?.map((c) => c.terminalId)).toEqual(['t3']);
    }
    const ghost = service.read('s1', { terminalId: 'ghost', maxChars: 100 });
    expect(ghost).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    if (isTerminalMcpErrorResult(ghost)) {
      expect(ghost.candidates?.map((c) => c.terminalId)).toEqual(['t1', 't2']);
    }
    const remote = service.read('s1', { terminalId: 'remote:x', maxChars: 100 });
    expect(remote).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    if (isTerminalMcpErrorResult(remote)) {
      expect(remote.candidates?.map((c) => c.terminalId)).toEqual(['t1', 't2']);
    }
    const noOthers = service.read('s3', { terminalId: 'ghost', maxChars: 100 });
    expect(noOthers).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    if (isTerminalMcpErrorResult(noOthers)) expect(noOthers.candidates).toBeUndefined();
    expect(service.read('s1', { after: 'c', tailLines: 2, maxChars: 10 })).toMatchObject({
      ok: false,
      code: 'INVALID_ARGS',
    });

    expect(host.create).not.toHaveBeenCalled();
    expect(host.input).not.toHaveBeenCalled();
    expect(host.resize).not.toHaveBeenCalled();
    expect(host.disposeTerminal).not.toHaveBeenCalled();
  });
});

describe('TerminalReadService incremental projection', () => {
  it('projects immediately, strips ANSI split across events, and pages by cursor without loss or duplication', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);

    const empty = readOk(service, 's1', { terminalId: 't1', tailLines: 5, maxChars: 100 });
    expect(empty.text).toBe('');

    sendData(host, 't1', 1, '\x1b[32m\x1b[0m');
    const afterAnsi = readOk(service, 's1', {
      terminalId: 't1',
      after: empty.nextCursor,
      maxChars: 100,
    });
    expect(afterAnsi.text).toBe('');
    expect(afterAnsi.nextCursor).toBe(empty.nextCursor);
    expect(afterAnsi.truncated).toBe(false);

    sendData(host, 't1', 1, 'he\x1b[3');
    sendData(host, 't1', 1, '2mllo\x1b[0');
    sendData(host, 't1', 1, 'm\r');
    sendData(host, 't1', 1, '\nworld');

    let cursor = afterAnsi.nextCursor;
    let text = '';
    let pages = 0;
    for (;;) {
      const page = readOk(service, 's1', {
        terminalId: 't1',
        after: cursor,
        maxChars: 3,
      });
      text += page.text;
      pages++;
      expect(page.overflow).toBe(false);
      cursor = page.nextCursor;
      if (!page.truncated) break;
      expect(pages).toBeLessThan(20);
    }
    expect(text).toBe('hello\nworld');
    expect(pages).toBeGreaterThan(1);

    const end = readOk(service, 's1', {
      terminalId: 't1',
      after: cursor,
      maxChars: 10,
    });
    expect(end.text).toBe('');
    expect(end.nextCursor).toBe(cursor);
    expect(end.truncated).toBe(false);
  });

  it('tailLines counts trailing newline correctly and tail maxChars truncation drains via after', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    sendData(host, 't1', 1, 'aaaa\nbbbb\n');

    const tail = readOk(service, 's1', { terminalId: 't1', tailLines: 2, maxChars: 4 });
    expect(tail).toMatchObject({
      text: 'aaaa',
      truncated: true,
      overflow: false,
      historyAvailable: true,
      degraded: false,
      status: 'running',
      incarnation: 1,
    });
    expect(parseTerminalCursor(tail.oldestCursor!)).toEqual({
      incarnation: 1,
      entrySeq: 1,
      projectedCharOffset: 0,
    });
    const rest = readOk(service, 's1', {
      terminalId: 't1',
      after: `  ${tail.nextCursor}  `,
      maxChars: 100,
    });
    expect(rest).toMatchObject({ text: '\nbbbb\n', truncated: false, overflow: false });
    expect(rest.oldestCursor).toBe(tail.oldestCursor);

    expect(readOk(service, 's1', { terminalId: 't1', tailLines: 1, maxChars: 100 }).text).toBe(
      'bbbb\n',
    );
  });

  it('returns typed errors for malformed and future/out-of-range cursors', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    sendData(host, 't1', 1, 'abc');

    expect(service.read('s1', { terminalId: 't1', after: 'not-a-cursor', maxChars: 10 })).toMatchObject({
      ok: false,
      code: 'INVALID_CURSOR',
    });
    expect(service.read('s1', { terminalId: 't1', after: 'tc1:1:0:0', maxChars: 10 })).toMatchObject({
      ok: false,
      code: 'INVALID_CURSOR',
    });
    expect(service.read('s1', { terminalId: 't1', after: 'tc1:0:1:0', maxChars: 10 })).toMatchObject({
      ok: false,
      code: 'INVALID_CURSOR',
    });
    expect(
      service.read('s1', {
        terminalId: 't1',
        after: encodeTerminalCursor({ incarnation: 1, entrySeq: 99, projectedCharOffset: 0 }),
        maxChars: 10,
      }),
    ).toMatchObject({ ok: false, code: 'CURSOR_OUT_OF_RANGE' });
    expect(
      service.read('s1', {
        terminalId: 't1',
        after: encodeTerminalCursor({ incarnation: 1, entrySeq: 1, projectedCharOffset: 999 }),
        maxChars: 10,
      }),
    ).toMatchObject({ ok: false, code: 'CURSOR_OUT_OF_RANGE' });

    const atEnd = encodeTerminalCursor({ incarnation: 1, entrySeq: 2, projectedCharOffset: 0 });
    expect(readOk(service, 's1', { terminalId: 't1', after: atEnd, maxChars: 10 })).toMatchObject({
      text: '',
      truncated: false,
      overflow: false,
    });
  });

  it('always returns oldestCursor so callers can re-read from the earliest retained position', () => {
    const host = new FakeReadHost();
    const service = makeService(host, { perTerminalBudgetChars: 6 });
    createTerminal(host, 's1', 't1', 1);

    const empty = readOk(service, 's1', { terminalId: 't1', tailLines: 5, maxChars: 100 });
    expect(parseTerminalCursor(empty.oldestCursor!)).toEqual({
      incarnation: 1,
      entrySeq: 1,
      projectedCharOffset: 0,
    });
    expect(empty.oldestCursor).toBe(empty.nextCursor);

    sendData(host, 't1', 1, 'abcdef');
    const tail = readOk(service, 's1', { terminalId: 't1', tailLines: 5, maxChars: 2 });
    expect(tail.oldestCursor).toBe(empty.oldestCursor);
    const after = readOk(service, 's1', {
      terminalId: 't1',
      after: tail.nextCursor,
      maxChars: 2,
    });
    expect(after.oldestCursor).toBe(empty.oldestCursor);

    sendData(host, 't1', 1, 'gh');
    const moved = readOk(service, 's1', { terminalId: 't1', tailLines: 5, maxChars: 100 });
    expect(moved.text).toBe('cdefgh');
    expect(parseTerminalCursor(moved.oldestCursor!)).toEqual({
      incarnation: 1,
      entrySeq: 1,
      projectedCharOffset: 2,
    });
    expect(parseTerminalCursor(moved.nextCursor)).toEqual({
      incarnation: 1,
      entrySeq: 3,
      projectedCharOffset: 0,
    });
  });

  it('rejects cursor offsets inside surrogate pairs and malformed cursors before rebuilt', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    sendData(host, 't1', 1, 'A😀B');

    expect(
      service.read('s1', {
        terminalId: 't1',
        after: encodeTerminalCursor({ incarnation: 1, entrySeq: 1, projectedCharOffset: 2 }),
        maxChars: 100,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_CURSOR' });
    expect(
      readOk(service, 's1', {
        terminalId: 't1',
        after: encodeTerminalCursor({ incarnation: 1, entrySeq: 1, projectedCharOffset: 1 }),
        maxChars: 100,
      }),
    ).toMatchObject({ text: '😀B', overflow: false });

    createTerminal(host, 's1', 't1', 2, { continuedHistory: false });
    sendData(host, 't1', 2, 'new');
    expect(service.read('s1', { terminalId: 't1', after: 'tc1:1:0:0', maxChars: 100 })).toMatchObject({
      ok: false,
      code: 'INVALID_CURSOR',
    });
    expect(service.read('s1', { terminalId: 't1', after: 'tc1:0:1:0', maxChars: 100 })).toMatchObject({
      ok: false,
      code: 'INVALID_CURSOR',
    });
    const rebuilt = readOk(service, 's1', {
      terminalId: 't1',
      after: encodeTerminalCursor({ incarnation: 1, entrySeq: 1, projectedCharOffset: 0 }),
      maxChars: 100,
    });
    expect(rebuilt).toMatchObject({ text: 'new', rebuilt: true, overflow: false, historyAvailable: true });
    expect(parseTerminalCursor(rebuilt.oldestCursor!)).toEqual({
      incarnation: 2,
      entrySeq: 1,
      projectedCharOffset: 0,
    });
  });

  it('reports per-terminal ring overflow from oldest and keeps historyAvailable explicit', () => {
    const host = new FakeReadHost();
    const service = makeService(host, { perTerminalBudgetChars: 6 });
    createTerminal(host, 's1', 't1', 1);
    const start = readOk(service, 's1', { terminalId: 't1', tailLines: 5, maxChars: 100 }).nextCursor;
    sendData(host, 't1', 1, 'abcde');
    sendData(host, 't1', 1, 'fg');

    const overflow = readOk(service, 's1', {
      terminalId: 't1',
      after: start,
      maxChars: 100,
    });
    expect(overflow).toMatchObject({
      text: 'bcdefg',
      overflow: true,
      truncated: false,
      historyAvailable: false,
    });
    expect(overflow.oldestCursor).toBeDefined();
    const atOldest = readOk(service, 's1', {
      terminalId: 't1',
      after: overflow.oldestCursor!,
      maxChars: 100,
    });
    expect(atOldest).toMatchObject({
      text: 'bcdefg',
      overflow: false,
      historyAvailable: false,
    });
  });

  it('propagates TUI degradation independently of truncation/overflow', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    sendData(host, 't1', 1, '\x1b[?1049h\x1b[2J\x1b[1;1Hprompt$');

    const result = readOk(service, 's1', { terminalId: 't1', tailLines: 10, maxChars: 100 });
    expect(result).toMatchObject({
      text: 'prompt$',
      degraded: true,
      overflow: false,
      truncated: false,
    });
    expect(result.historyAvailable).toBe(true);
  });
});

describe('TerminalReadService incarnation rebuild and lifecycle', () => {
  it('carries retained suffix on continuedHistory and rebuilds old cursor from the earliest entry, never tail', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    const initial = readOk(service, 's1', {
      terminalId: 't1',
      tailLines: 5,
      maxChars: 100,
    }).nextCursor;
    sendData(host, 't1', 1, 'old-1\nold-2\n');
    exitTerminal(host, 's1', 't1', 1, 0);
    createTerminal(host, 's1', 't1', 2, { continuedHistory: true });

    const carried = readOk(service, 's1', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 100,
    });
    expect(carried).toMatchObject({
      text: 'old-1\nold-2\n',
      incarnation: 2,
      status: 'running',
      historyAvailable: true,
    });

    sendData(host, 't1', 2, 'new-1\n');
    const first = readOk(service, 's1', {
      terminalId: 't1',
      after: initial,
      maxChars: 5,
    });
    expect(first).toMatchObject({
      text: 'old-1',
      rebuilt: true,
      historyAvailable: true,
      overflow: false,
      incarnation: 2,
      truncated: true,
    });
    expect(first.oldestCursor).toBeDefined();

    let text = first.text;
    let cursor = first.nextCursor;
    let guard = 0;
    while (guard++ < 20) {
      const page = readOk(service, 's1', {
        terminalId: 't1',
        after: cursor,
        maxChars: 5,
      });
      expect(page.rebuilt).toBeUndefined();
      text += page.text;
      cursor = page.nextCursor;
      if (!page.truncated) break;
    }
    expect(text).toBe('old-1\nold-2\nnew-1\n');
  });

  it('marks historyAvailable=false when continuedHistory has no retained old projection or it was cleared', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    const initial = readOk(service, 's1', {
      terminalId: 't1',
      tailLines: 5,
      maxChars: 100,
    }).nextCursor;
    sendData(host, 't1', 1, 'lost-history\n');
    host.emit({ type: 'evicted', id: 't1', incarnation: 1, owner: 's1' });
    expect(service.projectionCount).toBe(0);
    exitTerminal(host, 's1', 't1', 1, 0);
    createTerminal(host, 's1', 't1', 2, { continuedHistory: true });
    sendData(host, 't1', 2, 'fresh\n');

    expect(
      readOk(service, 's1', { terminalId: 't1', tailLines: 10, maxChars: 100 }),
    ).toMatchObject({ text: 'fresh\n', historyAvailable: false, incarnation: 2 });
    expect(
      readOk(service, 's1', { terminalId: 't1', after: initial, maxChars: 100 }),
    ).toMatchObject({
      text: 'fresh\n',
      rebuilt: true,
      historyAvailable: false,
      overflow: false,
    });
  });

  it('keeps historyAvailable=false when continuedHistory old projection was cleared by the global budget', () => {
    const host = new FakeReadHost();
    const service = makeService(host, {
      perTerminalBudgetChars: 5,
      globalBudgetChars: 5,
    });
    createTerminal(host, 's1', 't1', 1);
    const initial = readOk(service, 's1', {
      terminalId: 't1',
      tailLines: 5,
      maxChars: 100,
    }).nextCursor;
    sendData(host, 't1', 1, '11111');
    createTerminal(host, 's1', 't2', 2);
    sendData(host, 't2', 2, '22222');
    exitTerminal(host, 's1', 't1', 1, 0);
    createTerminal(host, 's1', 't1', 2, { continuedHistory: true });
    sendData(host, 't1', 2, 'next');

    expect(
      readOk(service, 's1', { terminalId: 't1', tailLines: 10, maxChars: 100 }),
    ).toMatchObject({ text: 'next', historyAvailable: false, incarnation: 2 });
    expect(
      readOk(service, 's1', { terminalId: 't1', after: initial, maxChars: 100 }),
    ).toMatchObject({
      text: 'next',
      rebuilt: true,
      historyAvailable: false,
      overflow: false,
    });
  });

  it('reports rebuilt historyAvailable=false when the new stream itself was trimmed', () => {
    const host = new FakeReadHost();
    const service = makeService(host, { perTerminalBudgetChars: 4 });
    createTerminal(host, 's1', 't1', 1);
    const oldCursor = readOk(service, 's1', {
      terminalId: 't1',
      tailLines: 5,
      maxChars: 100,
    }).nextCursor;
    sendData(host, 't1', 1, 'old');
    exitTerminal(host, 's1', 't1', 1, 0);
    createTerminal(host, 's1', 't1', 2, { continuedHistory: false });
    sendData(host, 't1', 2, 'abcdef');

    const rebuilt = readOk(service, 's1', {
      terminalId: 't1',
      after: oldCursor,
      maxChars: 4,
    });
    expect(rebuilt).toMatchObject({
      text: 'cdef',
      rebuilt: true,
      historyAvailable: false,
      overflow: false,
      incarnation: 2,
      truncated: false,
    });
    expect(rebuilt.oldestCursor).toBeDefined();
  });

  it('clears old projection on continuedHistory=false and still rebuilds old cursor from new stream earliest', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1, { initialCwd: '/old' });
    const start = readOk(service, 's1', {
      terminalId: 't1',
      tailLines: 5,
      maxChars: 100,
    }).nextCursor;
    sendData(host, 't1', 1, 'old\n');
    exitTerminal(host, 's1', 't1', 1, 0);
    createTerminal(host, 's1', 't1', 2, { continuedHistory: false, initialCwd: '/new' });
    sendData(host, 't1', 2, 'new\n');

    expect(
      readOk(service, 's1', { terminalId: 't1', tailLines: 10, maxChars: 100 }),
    ).toMatchObject({ text: 'new\n', incarnation: 2, historyAvailable: true });
    expect(
      readOk(service, 's1', { terminalId: 't1', after: start, maxChars: 100 }),
    ).toMatchObject({
      text: 'new\n',
      rebuilt: true,
      incarnation: 2,
      historyAvailable: true,
      overflow: false,
    });
  });

  it('clears old projection when same id/cwd crosses owner with continuedHistory=false', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 'owner-a', 't', 1);
    const oldCursor = readOk(service, 'owner-a', {
      terminalId: 't',
      tailLines: 5,
      maxChars: 100,
    }).nextCursor;
    sendData(host, 't', 1, 'secret-a\n');
    exitTerminal(host, 'owner-a', 't', 1, 0);

    host.set('owner-b', makeEntry('t', { incarnation: 2, initialCwd: '/work' }));
    host.emit({
      type: 'created',
      id: 't',
      incarnation: 2,
      initialCwd: '/work',
      owner: 'owner-b',
      continuedHistory: false,
    });
    sendData(host, 't', 2, 'new-b\n', 'owner-b');

    expect(service.list('owner-a')).toEqual({ terminals: [] });
    expect(
      readOk(service, 'owner-b', { terminalId: 't', tailLines: 10, maxChars: 100 }),
    ).toMatchObject({ text: 'new-b\n', incarnation: 2, historyAvailable: true });
    const rebuilt = readOk(service, 'owner-b', {
      terminalId: 't',
      after: oldCursor,
      maxChars: 100,
    });
    expect(rebuilt).toMatchObject({
      text: 'new-b\n',
      rebuilt: true,
      incarnation: 2,
      historyAvailable: true,
      overflow: false,
    });
  });

  it('ignores idempotent duplicate created events for the same incarnation', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    sendData(host, 't1', 1, 'ab');
    host.emit({
      type: 'created',
      id: 't1',
      incarnation: 1,
      initialCwd: '/work',
      owner: 's1',
      continuedHistory: false,
    });
    host.emit({
      type: 'created',
      id: 't1',
      incarnation: 1,
      initialCwd: '/work',
      owner: 's1',
      continuedHistory: true,
    });
    sendData(host, 't1', 1, 'cd');
    expect(
      readOk(service, 's1', { terminalId: 't1', tailLines: 10, maxChars: 100 }).text,
    ).toBe('abcd');
  });

  it('ignores stale incarnation events for data/exit/disposed/evicted', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    sendData(host, 't1', 1, 'old');
    exitTerminal(host, 's1', 't1', 1, 0);
    createTerminal(host, 's1', 't1', 2, { continuedHistory: false });
    sendData(host, 't1', 2, 'new');
    sendData(host, 't1', 1, 'STALE');
    host.emit({
      type: 'exit',
      id: 't1',
      incarnation: 1,
      shellExitCode: 99,
      owner: 's1',
    });
    host.emit({ type: 'disposed', id: 't1', incarnation: 1, owner: 's1' });
    host.emit({ type: 'evicted', id: 't1', incarnation: 1, owner: 's1' });

    expect(service.projectionCount).toBe(1);
    expect(
      readOk(service, 's1', { terminalId: 't1', tailLines: 10, maxChars: 100 }),
    ).toMatchObject({ text: 'new', status: 'running', incarnation: 2 });
  });

  it('marks exited on exit, returns metadata status/shellExitCode, and flushes pending surrogate text', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    sendData(host, 't1', 1, 'bye\r\n');
    exitTerminal(host, 's1', 't1', 1, 9, { lastOutputAt: 77 });

    expect(
      readOk(service, 's1', { terminalId: 't1', tailLines: 10, maxChars: 100 }),
    ).toMatchObject({
      text: 'bye\n',
      status: 'exited',
      shellExitCode: 9,
      historyAvailable: true,
      degraded: false,
    });

    createTerminal(host, 's2', 't2', 3);
    sendData(host, 't2', 3, 'x\ud83d');
    exitTerminal(host, 's2', 't2', 3, 0);
    expect(
      readOk(service, 's2', { terminalId: 't2', tailLines: 10, maxChars: 100 }).text,
    ).toBe('x\ud83d');
  });

  it('clears least recently used retained entries under global budget while keeping state and later output readable', () => {
    const host = new FakeReadHost();
    const service = makeService(host, {
      perTerminalBudgetChars: 10,
      globalBudgetChars: 15,
    });
    createTerminal(host, 's1', 't1', 1);
    const initial = readOk(service, 's1', {
      terminalId: 't1',
      tailLines: 5,
      maxChars: 100,
    }).nextCursor;
    sendData(host, 't1', 1, '0123456789');
    createTerminal(host, 's1', 't2', 2);
    sendData(host, 't2', 2, 'abcdefghij');

    expect(service.projectionCount).toBe(2);
    expect(service.retainedChars).toBe(10);

    const gap = readOk(service, 's1', {
      terminalId: 't1',
      after: initial,
      maxChars: 100,
    });
    expect(gap).toMatchObject({
      text: '',
      overflow: true,
      historyAvailable: false,
      incarnation: 1,
    });
    expect(gap.oldestCursor).toBe(gap.nextCursor);

    sendData(host, 't1', 1, 'later');
    const later = readOk(service, 's1', {
      terminalId: 't1',
      after: initial,
      maxChars: 100,
    });
    expect(later).toMatchObject({
      text: 'later',
      overflow: true,
      historyAvailable: false,
    });
    expect(
      readOk(service, 's1', { terminalId: 't2', tailLines: 5, maxChars: 100 }).text,
    ).toBe('abcdefghij');
  });

  it('cleans projection state on disposed and on service dispose, and ignores events after dispose', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    createTerminal(host, 's1', 't1', 1);
    sendData(host, 't1', 1, 'abc');
    expect(service.projectionCount).toBe(1);

    host.emit({ type: 'disposed', id: 't1', incarnation: 1, owner: 's1' });
    expect(service.projectionCount).toBe(0);
    expect(service.retainedChars).toBe(0);

    createTerminal(host, 's1', 't1', 2, { continuedHistory: true });
    expect(
      readOk(service, 's1', { terminalId: 't1', tailLines: 5, maxChars: 100 }),
    ).toMatchObject({ text: '', historyAvailable: false });

    sendData(host, 't1', 2, 'appended');
    service.dispose();
    expect(host.unsubscribeCalls).toBe(1);
    expect(service.projectionCount).toBe(0);
    expect(service.retainedChars).toBe(0);

    host.emit({
      type: 'created',
      id: 't9',
      incarnation: 1,
      initialCwd: '/work',
      owner: 's1',
      continuedHistory: false,
    });
    host.emit({ type: 'data', id: 't9', incarnation: 1, data: 'ignored' });
    expect(service.projectionCount).toBe(0);
    service.dispose();
    expect(host.unsubscribeCalls).toBe(1);
  });

  it('ignores remote events and projects ownerless data so a later owner backfill can read it', () => {
    const host = new FakeReadHost();
    const service = makeService(host);
    host.emit({
      type: 'created',
      id: 'remote:s1',
      incarnation: 1,
      initialCwd: '/work',
      owner: 's1',
      continuedHistory: false,
    });
    host.emit({
      type: 'data',
      id: 'remote:s1',
      incarnation: 1,
      data: 'secret',
      owner: 's1',
    });
    expect(service.projectionCount).toBe(0);
    expect(service.retainedChars).toBe(0);
    host.set('s1', makeEntry('remote:s1', { incarnation: 1 }));
    expect(service.read('s1', { terminalId: 'remote:s1', maxChars: 100 })).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
    expect(service.list('s1')).toEqual({ terminals: [] });

    host.emit({
      type: 'created',
      id: 't-ownerless',
      incarnation: 1,
      initialCwd: '/work',
      continuedHistory: false,
    });
    sendData(host, 't-ownerless', 1, 'pre-owner\n');
    expect(service.projectionCount).toBe(1);
    host.set('s2', makeEntry('t-ownerless', { incarnation: 1 }));
    expect(
      readOk(service, 's2', { terminalId: 't-ownerless', tailLines: 5, maxChars: 100 }).text,
    ).toBe('pre-owner\n');
  });
});
