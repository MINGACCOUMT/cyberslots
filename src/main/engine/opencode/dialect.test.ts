import { describe, expect, it } from 'vitest';
import { OPENCODE_CHILD_SSE_EXTRA_HANDLED, OPENCODE_SSE_CATALOG } from './dialect';
import { decodeOpencodeWireResult } from './opencodeWireDecoder';

describe('opencode dialect catalog and wire classification', () => {
  it('defines disjoint handled and ignored SSE event sets plus child extra handled', () => {
    const known = OPENCODE_SSE_CATALOG.listKnownTypes();
    for (const h of known.handled) {
      expect(OPENCODE_SSE_CATALOG.isIgnored(h)).toBe(false);
    }
    expect(OPENCODE_SSE_CATALOG.isHandled('form.cancelled')).toBe(true);
    expect(OPENCODE_SSE_CATALOG.isHandled('session.step.failed')).toBe(true);
    expect(OPENCODE_SSE_CATALOG.isIgnored('session.step.first-token')).toBe(true);
    // 2.5.x 新增帧已登记为 known-ignored（不得落 unknown）：durable execute 续跑数据与 env_secret 特性遥测。
    expect(OPENCODE_SSE_CATALOG.isIgnored('session.tool.durable')).toBe(true);
    expect(OPENCODE_SSE_CATALOG.isIgnored('env_secret.updated')).toBe(true);
    // 2.6.x 新增帧已登记为 known-ignored（不得落 unknown）：session_asset 特性（opt-in）的媒体资源索引事件。
    expect(OPENCODE_SSE_CATALOG.isIgnored('session.asset.added')).toBe(true);
    expect(OPENCODE_SSE_CATALOG.isIgnored('session.asset.updated')).toBe(true);
    expect(OPENCODE_SSE_CATALOG.isIgnored('session.asset.removed')).toBe(true);
    expect(OPENCODE_CHILD_SSE_EXTRA_HANDLED.has('session.model.selected')).toBe(true);
  });

  it('surfaces safe-ignore, unknown, and parse-fail issues from decodeOpencodeWireResult', () => {
    const ignored = decodeOpencodeWireResult({ type: 'session.compaction.delta', data: {} }, { turnId: 1 });
    expect(ignored.intents).toEqual([]);
    expect(ignored.issues).toMatchObject([
      { kind: 'safe-ignore', engine: 'opencode', detail: 'sse:session.compaction.delta', severity: 'info' },
    ]);

    const unknown = decodeOpencodeWireResult({ type: 'session.brandNewEvent', data: {} }, { turnId: 1 });
    expect(unknown.intents).toEqual([]);
    expect(unknown.issues).toMatchObject([
      { kind: 'unknown', engine: 'opencode', detail: 'sse:session.brandNewEvent' },
    ]);

    const parseFail = decodeOpencodeWireResult('bad-frame', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([
      { kind: 'parse-fail', engine: 'opencode', detail: 'invalid-opencode-wire-record' },
    ]);
  });
});
