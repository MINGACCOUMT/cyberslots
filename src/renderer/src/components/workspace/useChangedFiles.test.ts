// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import type { SessionChangeEntry } from '@shared/ipc';
import { fetchChangesDeduped } from './useChangedFiles';

describe('fetchChangesDeduped', () => {
  it('在途期间不同 refreshTick 不穿透并发，仅在落地后补拉 1 次 trailing 请求', async () => {
    let active = 0;
    let peak = 0;
    let calls = 0;
    let releaseFirst!: (v: SessionChangeEntry[]) => void;

    const fetcher = (tag: string) => async (): Promise<SessionChangeEntry[]> => {
      calls += 1;
      active += 1;
      peak = Math.max(peak, active);
      try {
        if (calls === 1) {
          return await new Promise<SessionChangeEntry[]>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return [{ path: tag, added: 1, removed: 0, status: 'M' } as unknown as SessionChangeEntry];
      } finally {
        active -= 1;
      }
    };

    const p1 = fetchChangesDeduped('s-dedup', 's-dedup|1|0', fetcher('first'));
    const p2 = fetchChangesDeduped('s-dedup', 's-dedup|2|0', fetcher('second'));
    const p3 = fetchChangesDeduped('s-dedup', 's-dedup|3|0', fetcher('third'));

    expect(calls).toBe(1);
    expect(peak).toBe(1);

    releaseFirst([]);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual([]);
    expect(r2).toEqual([{ path: 'third', added: 1, removed: 0, status: 'M' }]);
    expect(r3).toEqual([{ path: 'third', added: 1, removed: 0, status: 'M' }]);
    expect(calls).toBe(2);
    expect(peak).toBe(1);
  });

  it('fetcher 同步抛错不泄漏 flightsBySession，后续调用可正常恢复', async () => {
    await expect(
      fetchChangesDeduped('s-sync-err', 's-sync-err|0', () => {
        throw new Error('sync boom');
      }),
    ).rejects.toThrow('sync boom');

    const ok = await fetchChangesDeduped('s-sync-err', 's-sync-err|1', async () => [
      { path: 'recovered.ts', added: 1, removed: 0, status: 'M' } as unknown as SessionChangeEntry,
    ]);
    expect(ok).toEqual([{ path: 'recovered.ts', added: 1, removed: 0, status: 'M' }]);
  });
});
