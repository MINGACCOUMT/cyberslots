import v8 from 'node:v8';

import {
  mbFromBytes,
  PERF_BUDGETS,
  PERF_MAIN_SAMPLE_MS,
  PERF_WINDOW_MS,
  perfLoggingEnabled,
} from '@shared/perfBudgets';
import { log } from '../log/logger';
import { registerManagedInterval, type ManagedIntervalHandle } from './managedRuntime';
import type { MainPerfSample, PerfPressure } from './perfMonitor';

export type MemoryPressureLevel = 'warn' | 'critical';

export interface MemoryReclaimer {
  name: string;
  reclaim: (level: MemoryPressureLevel) => Record<string, number> | void;
}

export interface MemoryPressureReliefResult {
  level: MemoryPressureLevel;
  heapUsedMb: number;
  largeObjectMb: number;
  heapLimitMb: number;
  reclaimed: Record<string, Record<string, number>>;
}

export const MEMORY_PRESSURE_RELIEF_MSG = 'memory pressure relief';

const CRITICAL_HEAP_LIMIT_RATIO = 0.7;

/** 按 V8 large_object_space / heapUsed 与堆上限比例划分主进程内存压力档位（仅增长预警不触发清理）。 */
export function classifyMemoryPressureLevel(
  sample: Pick<MainPerfSample, 'heapUsedMb' | 'largeObjectMb'>,
  heapLimitMb: number,
): MemoryPressureLevel | null {
  const largeWarn = PERF_BUDGETS['main.largeObject'].warnMb;
  const heapWarn = PERF_BUDGETS['main.heapUsed'].warnMb;
  if (
    sample.largeObjectMb >= largeWarn * 2 ||
    sample.heapUsedMb >= heapWarn * 2 ||
    (heapLimitMb > 0 && sample.heapUsedMb / heapLimitMb >= CRITICAL_HEAP_LIMIT_RATIO)
  ) {
    return 'critical';
  }
  if (sample.largeObjectMb >= largeWarn || sample.heapUsedMb >= heapWarn) {
    return 'warn';
  }
  return null;
}

export interface MemoryPressureReliefDeps {
  reclaimers: readonly MemoryReclaimer[];
  now?: () => number;
  heapLimitMb?: () => number;
  logger?: Pick<typeof log, 'warn'>;
  cooldownMs?: number;
  logThrottleMs?: number;
}

function sampleHeapPressureFallback(): MainPerfSample {
  const memory = process.memoryUsage();
  const spaces = v8.getHeapSpaceStatistics();
  const spaceMb = (name: string): number => mbFromBytes(spaces.find((s) => s.space_name === name)?.space_used_size ?? 0);
  return {
    heapUsedMb: mbFromBytes(memory.heapUsed),
    oldSpaceMb: spaceMb('old_space'),
    largeObjectMb: spaceMb('large_object_space'),
    processCount: 0,
    processByType: {},
    processCpuPercent: 0,
    processMemoryMb: 0,
  };
}

/** 创建主进程内存压力主动释放控制器：带节流冷却，warn→critical 升级可立即穿透执行；零回收重复告警按 5 分钟节流。 */
export function createMemoryPressureRelief(deps: MemoryPressureReliefDeps): {
  handlePressure: (pressure: PerfPressure) => MemoryPressureReliefResult | null;
  startFallbackIfPerfLogOff: (sampleFn?: () => MainPerfSample) => ManagedIntervalHandle | undefined;
} {
  const cooldownMs = deps.cooldownMs ?? PERF_MAIN_SAMPLE_MS;
  const logThrottleMs = deps.logThrottleMs ?? PERF_WINDOW_MS;
  const heapLimitMb = deps.heapLimitMb ?? (() => mbFromBytes(v8.getHeapStatistics().heap_size_limit));
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? log;

  let lastRunAt = Number.NEGATIVE_INFINITY;
  let lastLevel: MemoryPressureLevel | null = null;
  let lastLogAt = Number.NEGATIVE_INFINITY;
  let lastLoggedLevel: MemoryPressureLevel | null = null;

  const handlePressure = (pressure: PerfPressure): MemoryPressureReliefResult | null => {
    if (pressure.kind !== 'memory pressure') return null;
    const limit = heapLimitMb();
    const level = classifyMemoryPressureLevel(pressure.sample, limit);
    if (!level) return null;

    const t = now();
    const inCooldown = t >= lastRunAt && t - lastRunAt < cooldownMs;
    const escalated = level === 'critical' && lastLevel !== 'critical';
    if (inCooldown && !escalated) return null;

    lastRunAt = t;
    lastLevel = level;

    const reclaimed: Record<string, Record<string, number>> = {};
    let totalReclaimed = 0;
    for (const r of deps.reclaimers) {
      try {
        const raw = r.reclaim(level);
        if (raw && typeof raw === 'object') {
          const stats: Record<string, number> = {};
          for (const [k, val] of Object.entries(raw)) {
            if (typeof val === 'number' && Number.isFinite(val)) {
              stats[k] = val;
              totalReclaimed += val;
            }
          }
          reclaimed[r.name] = stats;
        }
      } catch (err) {
        if (perfLoggingEnabled()) {
          logger.warn(
            'perf.main',
            'memory pressure reclaimer failed',
            { reclaimer: r.name, level },
            err instanceof Error ? err : undefined,
          );
        }
      }
    }

    const shouldLog =
      perfLoggingEnabled() &&
      (totalReclaimed > 0 || level !== lastLoggedLevel || t < lastLogAt || t - lastLogAt >= logThrottleMs);
    if (shouldLog) {
      lastLogAt = t;
      lastLoggedLevel = level;
      logger.warn('perf.main', MEMORY_PRESSURE_RELIEF_MSG, {
        level,
        heapUsedMb: pressure.sample.heapUsedMb,
        largeObjectMb: pressure.sample.largeObjectMb,
        heapLimitMb: limit,
        reclaimed,
      });
    }

    return {
      level,
      heapUsedMb: pressure.sample.heapUsedMb,
      largeObjectMb: pressure.sample.largeObjectMb,
      heapLimitMb: limit,
      reclaimed,
    };
  };

  return {
    handlePressure,
    startFallbackIfPerfLogOff(sampleFn = sampleHeapPressureFallback): ManagedIntervalHandle | undefined {
      if (perfLoggingEnabled()) return undefined;
      return registerManagedInterval('memory-pressure-guard', PERF_MAIN_SAMPLE_MS, () => {
        handlePressure({ kind: 'memory pressure', sample: sampleFn() });
      });
    },
  };
}
