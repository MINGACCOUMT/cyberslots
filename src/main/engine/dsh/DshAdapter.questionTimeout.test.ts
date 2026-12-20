import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { compatAudit } from '../compatAudit';
import {
  createFakeDshSession,
  type FakeDshSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { normalizeEventsItem } from './protocol';

const ORIGINAL_FETCH = globalThis.fetch;
const sessions: FakeDshSession[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.dispose()));
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

function questionFrame(eventId = 'evt-cua-1'): Record<string, unknown> {
  return {
    type: 'waterfall',
    event: 'user-questions/request',
    eventId,
    agentId: 'app-ses1',
    request: {
      timeout: { id: 'deadline-cua-1' },
      questions: [{ id: 'cua-app-access', question: 'Allow computer use?', options: [{ label: 'Allow' }, { label: 'Deny' }] }],
    },
  };
}

function feed(session: FakeDshSession, frame = questionFrame()): void {
  const evt = normalizeEventsItem(frame);
  expect(evt).toMatchObject({ kind: 'questionRequested', timeoutId: 'deadline-cua-1' });
  if (evt?.kind === 'questionRequested') session.host.emitSessionEvent('app-ses1', evt);
}

function holdCall(session: FakeDshSession): { endpoint: string; payload: Record<string, unknown> } | undefined {
  return session.rpcCalls.find((c) => c.endpoint === 'userQuestions/holdTimeout');
}

describe('dsh CUA 阻塞提问 deadline', () => {
  it('交互出卡即 holdTimeout(agent,id)，问题仍由用户作答', async () => {
    const session = createFakeDshSession({
      onRpc: (endpoint) => endpoint === 'userQuestions/holdTimeout' ? { ok: true, value: true } : undefined,
    });
    sessions.push(session);
    await session.start();
    feed(session);

    await vi.waitFor(() => expect(holdCall(session)).toBeDefined());
    expect(holdCall(session)?.payload.args).toEqual({ agent: 'app-ses1', id: 'deadline-cua-1' });
    const card = session.events.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
    expect(card?.isQuestion).toBe(true);
    expect(session.host.responded).toEqual([]);
  });

  it('hold 被拒不伪装成功：留兼容审计且卡不消失', async () => {
    const audit = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const session = createFakeDshSession({
      onRpc: (endpoint) => endpoint === 'userQuestions/holdTimeout' ? { ok: true, value: false } : undefined,
    });
    sessions.push(session);
    await session.start();
    feed(session);

    await vi.waitFor(() => {
      expect(audit).toHaveBeenCalledWith('dsh', 'rejected-method', 'userQuestions/holdTimeout', 'question timeout is no longer active');
    });
    expect(session.events.some((e) => e.type === 'permission.request' && e.isQuestion)).toBe(true);
  });

  it('无人值守仍整批取消，不持有 deadline', async () => {
    const session = createFakeDshSession({ unattended: true });
    sessions.push(session);
    await session.start();
    feed(session);

    await vi.waitFor(() => expect(session.host.responded).toHaveLength(1));
    expect(session.host.responded[0]).toMatchObject({ eventId: 'evt-cua-1', outcome: { kind: 'rejected' } });
    expect(holdCall(session)).toBeUndefined();
  });
});
