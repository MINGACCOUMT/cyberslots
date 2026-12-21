import { describe, expect, it } from 'vitest';

import { normalizeReplayPath, type ReplayPathRoots } from './replayPath';
import { normalizeTurnEndOrder } from './turnEndOrder';

describe('normalizeReplayPath (POSIX / Windows cross-platform parity)', () => {
  const cases: ReadonlyArray<{
    name: string;
    roots: ReplayPathRoots;
    rawTitle: string;
    rawLocation: string;
    rawDiffPath: string;
  }> = [
    {
      name: 'POSIX tmpdir',
      roots: {
        cwd: '/tmp/cs-omp-replay-abc123/project',
        sessionDir: '/tmp/cs-omp-replay-abc123/session',
      },
      rawTitle: 'read /tmp/cs-omp-replay-abc123/project/src/index.ts',
      rawLocation: '/tmp/cs-omp-replay-abc123/project/src/index.ts',
      rawDiffPath: '/tmp/cs-omp-replay-abc123/session/patch.diff',
    },
    {
      name: 'Windows Temp backslash paths',
      roots: {
        cwd: 'C:\\Users\\runner\\AppData\\Local\\Temp\\cs-omp-replay-xyz987654\\project',
        sessionDir: 'C:\\Users\\runner\\AppData\\Local\\Temp\\cs-omp-replay-xyz987654\\session',
      },
      rawTitle: 'read C:\\Users\\runner\\AppData\\Local\\Temp\\cs-omp-replay-xyz987654\\project\\src\\index.ts',
      rawLocation: 'C:\\Users\\runner\\AppData\\Local\\Temp\\cs-omp-replay-xyz987654\\project\\src\\index.ts',
      rawDiffPath: 'C:\\Users\\runner\\AppData\\Local\\Temp\\cs-omp-replay-xyz987654\\session\\patch.diff',
    },
  ];

  it('normalizes title, locations, and diff.path identically across POSIX and Windows roots', () => {
    const results = cases.map((c) => ({
      title: normalizeReplayPath(c.rawTitle, c.roots),
      location: normalizeReplayPath(c.rawLocation, c.roots),
      diffPath: normalizeReplayPath(c.rawDiffPath, c.roots),
    }));

    expect(results[0]).toEqual({
      title: 'read <cwd>/src/index.ts',
      location: '<cwd>/src/index.ts',
      diffPath: '<sessionDir>/patch.diff',
    });
    expect(results[1]).toEqual(results[0]);
  });

  it('matches Windows drive/path case-insensitively', () => {
    const roots: ReplayPathRoots = {
      cwd: 'C:\\Users\\Runner\\Temp\\project',
      sessionDir: 'C:\\Users\\Runner\\Temp\\session',
    };
    expect(normalizeReplayPath('c:\\users\\runner\\temp\\project\\src\\a.ts', roots)).toBe('<cwd>/src/a.ts');
  });

  it('prefers the longest root for nested cwd/sessionDir directories', () => {
    const roots: ReplayPathRoots = {
      cwd: '/tmp/root',
      sessionDir: '/tmp/root/sessions',
    };
    expect(normalizeReplayPath('/tmp/root/sessions/a.jsonl', roots)).toBe('<sessionDir>/a.jsonl');
    expect(normalizeReplayPath('/tmp/root/src/a.ts', roots)).toBe('<cwd>/src/a.ts');
  });

  it('enforces path boundaries to prevent prefix collisions', () => {
    const roots: ReplayPathRoots = {
      cwd: '/tmp/work',
      sessionDir: '/tmp/sess',
    };
    expect(normalizeReplayPath('/tmp/workspace/a.ts', roots)).toBe('/tmp/workspace/a.ts');
    expect(normalizeReplayPath('/tmp/work-2/a.ts', roots)).toBe('/tmp/work-2/a.ts');
    expect(normalizeReplayPath('/var/tmp/work/a.ts', roots)).toBe('/var/tmp/work/a.ts');
    expect(normalizeReplayPath('read /tmp/work/a.ts', roots)).toBe('read <cwd>/a.ts');
  });

  it('rejects empty or whitespace-only roots', () => {
    expect(() => normalizeReplayPath('/tmp/a', { cwd: '', sessionDir: '/tmp/s' })).toThrow(/empty/i);
    expect(() => normalizeReplayPath('/tmp/a', { cwd: '/tmp/c', sessionDir: '   ' })).toThrow(/empty/i);
  });
});

describe('normalizeTurnEndOrder (step ① idle strip before step ② turn.ended reorder)', () => {
  it('strips inter-turn idle even when turn.ended(1) precedes turn.started(2) and turn.ended(2) lands late', () => {
    // Regression guard: if step ② reordered turn.ended before step ① filtered idle,
    // turn.ended(1) would be spliced right AFTER the inter-turn idle (before turn.started(2)),
    // turning betweenTurns false and leaving idleStatusCount = 1 instead of 0.
    const summary = normalizeTurnEndOrder({
      events: [
        { type: 'turn.started', turnId: 1 },
        { type: 'turn.ended', turnId: 1 },
        { type: 'session.status', status: 'idle' },
        { type: 'turn.started', turnId: 2 },
        { type: 'assistant.text', turnId: 2 },
        { type: 'turn.started', turnId: 3 },
        { type: 'turn.ended', turnId: 2 },
        { type: 'turn.ended', turnId: 3 },
      ],
      eventTypes: ['turn.started', 'turn.ended', 'assistant.text', 'session.status', 'usage.update'],
    });

    expect(summary.idleStatusCount).toBe(0);
    expect(summary.sessionStatusCounts).toEqual({});
    expect(summary.eventTypes).toEqual([
      'assistant.text',
      'session.status',
      'turn.ended',
      'turn.started',
      'usage.update',
    ]);
    const events = summary.events as Array<{ type: string; turnId?: number }>;
    expect(events.map((e) => `${e.type}:${e.turnId}`)).toEqual([
      'turn.started:1',
      'turn.ended:1',
      'turn.started:2',
      'assistant.text:2',
      'turn.ended:2',
      'turn.started:3',
      'turn.ended:3',
    ]);
  });

  it('strips inter-turn idle even when session.status(running) sits between idle and turn.started', () => {
    const summary = normalizeTurnEndOrder({
      events: [
        { type: 'turn.started', turnId: 1 },
        { type: 'turn.ended', turnId: 1 },
        { type: 'session.status', status: 'idle' },
        { type: 'session.status', status: 'running' },
        { type: 'turn.started', turnId: 2 },
        { type: 'turn.ended', turnId: 2 },
      ],
    });

    expect(summary.idleStatusCount).toBe(0);
    expect(summary.sessionStatusCounts).toEqual({ running: 1 });
  });

  it('preserves trailing idle at session end while dropping inter-turn idle', () => {
    const summary = normalizeTurnEndOrder({
      events: [
        { type: 'turn.started', turnId: 1 },
        { type: 'turn.ended', turnId: 1 },
        { type: 'session.status', status: 'idle' },
        { type: 'turn.started', turnId: 2 },
        { type: 'turn.ended', turnId: 2 },
        { type: 'session.status', status: 'idle' },
      ],
    });

    expect(summary.idleStatusCount).toBe(1);
    expect(summary.sessionStatusCounts).toEqual({ idle: 1 });
  });

  it('reorders late turn.ended(1) ahead of turnId 2 entries without dropping turn count', () => {
    const summary = normalizeTurnEndOrder({
      events: [
        { type: 'turn.started', turnId: 1 },
        { type: 'turn.started', turnId: 2 },
        { type: 'turn.ended', turnId: 1 },
        { type: 'turn.ended', turnId: 2 },
      ],
    });

    const events = summary.events as Array<{ type: string; turnId?: number }>;
    expect(events.map((e) => `${e.type}:${e.turnId}`)).toEqual([
      'turn.started:1',
      'turn.ended:1',
      'turn.started:2',
      'turn.ended:2',
    ]);
  });
});
