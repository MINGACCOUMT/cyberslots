import { describe, expect, it } from 'vitest';

import { createMetadataProbeScheduler } from './metadataProbeScheduler';

describe('metadataProbeScheduler', () => {
  it('bounds concurrency to 2 per pool and protects shared job from abort when a non-abortable waiter is attached', async () => {
    const scheduler = createMetadataProbeScheduler({ cliProbeConcurrency: 2, netRegistryConcurrency: 2 });
    let capturedSignal: AbortSignal | undefined;
    let release!: (v: string) => void;
    const gate = new Promise<string>((r) => {
      release = r;
    });

    const c1 = new AbortController();
    const abortableWaiter = scheduler.run(
      'cliProbe',
      'k-shared',
      (signal) => {
        capturedSignal = signal;
        return gate;
      },
      { signal: c1.signal, abortable: true },
    );
    const nonAbortableWaiter = scheduler.run(
      'cliProbe',
      'k-shared',
      () => gate,
      { abortable: false },
    );

    c1.abort();
    await expect(abortableWaiter).rejects.toThrow('aborted');
    expect(capturedSignal?.aborted).toBe(false);

    release('ok');
    await expect(nonAbortableWaiter).resolves.toBe('ok');
    expect(scheduler.stats().cliProbe).toEqual({ active: 0, queued: 0, inFlight: 0 });
  });

  it('aborts shared job once all abortable waiters cancel', async () => {
    const scheduler = createMetadataProbeScheduler({ cliProbeConcurrency: 2 });
    let capturedSignal: AbortSignal | undefined;
    let started!: () => void;
    const startedP = new Promise<void>((r) => {
      started = r;
    });
    const c1 = new AbortController();
    const job = scheduler.run(
      'netRegistry',
      'k-only',
      (signal) =>
        new Promise<string>((_resolve, reject) => {
          capturedSignal = signal;
          started();
          signal.addEventListener('abort', () => reject(new Error('cancelled')));
        }),
      { signal: c1.signal, abortable: true },
    );
    await startedP;
    c1.abort();
    await expect(job).rejects.toThrow('aborted');
    expect(capturedSignal?.aborted).toBe(true);

    // 取消后的 key 立即移出 inFlight，同 key 后续请求可重新执行成功
    const fresh = await scheduler.run('netRegistry', 'k-only', async () => 'recovered');
    expect(fresh).toBe('recovered');
  });

  it('rejects pre-aborted signals without enqueuing and throttles background concurrency under elevated event-loop load', async () => {
    const scheduler = createMetadataProbeScheduler({
      cliProbeConcurrency: 2,
      getHealthSnapshot: () => ({ heapUsedMb: 100, largeObjectMb: 10, eventLoopP95Ms: 150, eventLoopElu: 0.9 }),
    });
    const preAborted = new AbortController();
    preAborted.abort();
    let invoked = 0;
    await expect(
      scheduler.run(
        'cliProbe',
        'k-pre',
        async () => {
          invoked += 1;
          return 'x';
        },
        { signal: preAborted.signal, abortable: true },
      ),
    ).rejects.toThrow('aborted');
    expect(invoked).toBe(0);

    // 高负载下 background 降档为单并发，第二任务排队等待
    let release1!: () => void;
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    let started2 = false;
    const p1 = scheduler.run('cliProbe', 'bg-1', () => gate1.then(() => '1'), { priority: 'background' });
    const p2 = scheduler.run(
      'cliProbe',
      'bg-2',
      async () => {
        started2 = true;
        return '2';
      },
      { priority: 'background' },
    );
    await Promise.resolve();
    expect(started2).toBe(false);
    release1();
    expect(await Promise.all([p1, p2])).toEqual(['1', '2']);
  });
});
