/**
 * metadataProbeScheduler — 最外层可丢弃元数据探测的轻量限流器。
 *
 * 硬边界：
 * - 零 `electron` 静态依赖（健康读数通过可选回调注入，避免污染纯 Node 测试）；
 * - 仅包装最外层可丢弃元数据探测（`cliProbe` 并发 2，`netRegistry` 并发 2）；
 * - 严禁接入前台会话 spawn / 赛马 / cron / 审批 / 升级回读校验；
 * - 共享 in-flight 任务支持按 waiter 引用计数的取消：只要存在任一不可取消 waiter，
 *   共享任务绝不被 AbortController 中断。
 */

export type MetadataProbePool = 'cliProbe' | 'netRegistry';
export type MetadataProbePriority = 'interactive' | 'background';

export interface MainHealthSnapshot {
  heapUsedMb: number;
  largeObjectMb: number;
  eventLoopP95Ms: number;
  eventLoopElu: number;
}

export interface MetadataProbeSchedulerOptions {
  cliProbeConcurrency?: number;
  netRegistryConcurrency?: number;
  getHealthSnapshot?: () => MainHealthSnapshot | undefined;
}

interface PendingTask {
  priority: MetadataProbePriority;
  start: () => void;
}

interface SharedJob<T> {
  controller: AbortController;
  promise: Promise<T>;
  abortableWaiters: number;
  nonAbortableWaiters: number;
  settled: boolean;
}

export interface MetadataProbeScheduler {
  run<T>(
    pool: MetadataProbePool,
    key: string,
    fn: (signal: AbortSignal) => Promise<T>,
    opts?: { priority?: MetadataProbePriority; signal?: AbortSignal; abortable?: boolean },
  ): Promise<T>;
  stats(): Record<MetadataProbePool, { active: number; queued: number; inFlight: number }>;
}

const DEFAULT_LIMITS: Record<MetadataProbePool, number> = {
  cliProbe: 2,
  netRegistry: 2,
};

export function createMetadataProbeScheduler(opts: MetadataProbeSchedulerOptions = {}): MetadataProbeScheduler {
  const limits: Record<MetadataProbePool, number> = {
    cliProbe: Math.max(1, opts.cliProbeConcurrency ?? DEFAULT_LIMITS.cliProbe),
    netRegistry: Math.max(1, opts.netRegistryConcurrency ?? DEFAULT_LIMITS.netRegistry),
  };
  const active: Record<MetadataProbePool, number> = { cliProbe: 0, netRegistry: 0 };
  const queues: Record<MetadataProbePool, PendingTask[]> = { cliProbe: [], netRegistry: [] };
  const inFlight: Record<MetadataProbePool, Map<string, SharedJob<unknown>>> = {
    cliProbe: new Map(),
    netRegistry: new Map(),
  };

  const effectiveLimit = (pool: MetadataProbePool, priority: MetadataProbePriority): number => {
    const base = limits[pool];
    if (priority === 'background' && base > 1) {
      const health = opts.getHealthSnapshot?.();
      if (health && (health.eventLoopP95Ms >= 100 || health.eventLoopElu >= 0.85)) {
        return 1;
      }
    }
    return base;
  };

  const pump = (pool: MetadataProbePool): void => {
    const q = queues[pool];
    while (q.length > 0) {
      const nextIdx = q.findIndex((item) => item.priority === 'interactive');
      const idx = nextIdx >= 0 ? nextIdx : 0;
      const candidate = q[idx]!;
      if (active[pool] >= effectiveLimit(pool, candidate.priority)) break;
      q.splice(idx, 1);
      active[pool] += 1;
      candidate.start();
    }
  };

  const acquireSlot = (pool: MetadataProbePool, priority: MetadataProbePriority): Promise<() => void> =>
    new Promise((resolve) => {
      const start = (): void => {
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          active[pool] = Math.max(0, active[pool] - 1);
          pump(pool);
        });
      };
      queues[pool].push({ priority, start });
      pump(pool);
    });

  return {
    run<T>(
      pool: MetadataProbePool,
      key: string,
      fn: (signal: AbortSignal) => Promise<T>,
      runOpts: { priority?: MetadataProbePriority; signal?: AbortSignal; abortable?: boolean } = {},
    ): Promise<T> {
      const priority = runOpts.priority ?? 'background';
      const abortable = runOpts.abortable !== false;
      const extSignal = runOpts.signal;
      if (abortable && extSignal?.aborted) {
        return Promise.reject(Object.assign(new Error('metadata probe aborted'), { name: 'AbortError' }));
      }
      const jobs = inFlight[pool];
      let job = jobs.get(key) as SharedJob<T> | undefined;
      if (job && (job.settled || job.controller.signal.aborted)) {
        jobs.delete(key);
        job = undefined;
      }

      if (!job) {
        const controller = new AbortController();
        const created: SharedJob<T> = {
          controller,
          abortableWaiters: 0,
          nonAbortableWaiters: 0,
          settled: false,
          promise: (async () => {
            const release = await acquireSlot(pool, priority);
            try {
              if (controller.signal.aborted) {
                throw Object.assign(new Error('metadata probe aborted'), { name: 'AbortError' });
              }
              return await fn(controller.signal);
            } finally {
              release();
            }
          })().finally(() => {
            created.settled = true;
            if (jobs.get(key) === created) jobs.delete(key);
          }),
        };
        jobs.set(key, created as SharedJob<unknown>);
        job = created;
      }

      if (abortable) job.abortableWaiters += 1;
      else job.nonAbortableWaiters += 1;

      if (!extSignal || !abortable) {
        return job.promise.finally(() => {
          if (abortable) job!.abortableWaiters = Math.max(0, job!.abortableWaiters - 1);
          else job!.nonAbortableWaiters = Math.max(0, job!.nonAbortableWaiters - 1);
        });
      }

      return new Promise<T>((resolve, reject) => {
        let detached = false;
        const detach = (): void => {
          if (detached) return;
          detached = true;
          extSignal.removeEventListener('abort', onAbort);
          job!.abortableWaiters = Math.max(0, job!.abortableWaiters - 1);
        };
        const onAbort = (): void => {
          detach();
          if (!job!.settled && job!.nonAbortableWaiters === 0 && job!.abortableWaiters === 0) {
            if (jobs.get(key) === job) jobs.delete(key);
            job!.controller.abort();
          }
          reject(Object.assign(new Error('metadata probe aborted'), { name: 'AbortError' }));
        };
        if (extSignal.aborted) {
          onAbort();
          return;
        }
        extSignal.addEventListener('abort', onAbort, { once: true });
        job!.promise.then(
          (val) => {
            detach();
            resolve(val);
          },
          (err) => {
            detach();
            reject(err);
          },
        );
      });
    },

    stats() {
      return {
        cliProbe: { active: active.cliProbe, queued: queues.cliProbe.length, inFlight: inFlight.cliProbe.size },
        netRegistry: { active: active.netRegistry, queued: queues.netRegistry.length, inFlight: inFlight.netRegistry.size },
      };
    },
  };
}
