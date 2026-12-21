import { engineManifest, mapEngineManifests } from './engines';
import type { EngineConfigsSnapshot, EngineId, EngineMap } from './types';

export interface EngineCliPlanReading {
  version?: string;
  installed?: boolean;
}

function isUnknownProbe(snap: EngineConfigsSnapshot, engine: EngineId): boolean {
  const entry = snap?.[engine] as { probeState?: string } | undefined;
  return entry?.probeState === 'unknown';
}

export function engineCliReadingFromSnapshot(
  snap: EngineConfigsSnapshot,
  engine: EngineId,
): EngineCliPlanReading {
  if (isUnknownProbe(snap, engine)) return { version: undefined, installed: undefined };
  return engineManifest(engine)?.cliPlanReading(snap) ?? {};
}

export function engineCliReadingsFromSnapshot(
  snap: EngineConfigsSnapshot,
): EngineMap<EngineCliPlanReading> {
  return mapEngineManifests((m) =>
    isUnknownProbe(snap, m.id) ? { version: undefined, installed: undefined } : m.cliPlanReading(snap),
  );
}
