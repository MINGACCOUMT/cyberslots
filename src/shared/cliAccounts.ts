import type { EngineId } from './types';
import { ENGINE_IDS, CLI_PROFILE_SPECS } from './engines';

/** Keep the native pool as the only account UI for engines that already provide it. */
export function cliProfileEngine(name: string): EngineId | undefined {
  return ENGINE_IDS.find(id => id === name && CLI_PROFILE_SPECS[id] !== null);
}

export type HotCliAccountEngine = 'dsh' | 'kimi';

export function isHotCliAccountEngine(engine: string | undefined): engine is HotCliAccountEngine {
  return engine === 'dsh' || engine === 'kimi';
}

export interface CliAccountRequest {
  engine: EngineId;
  action: 'list' | 'add' | 'select' | 'remove' | 'check';
  id?: string;
  sessionId?: string;
}
export interface CliAccountRow {
  id: string;
  status: 'grant' | 'key' | 'unknown' | 'error' | 'configured';
  command: string;
  check?: 'ok' | 'expired' | 'denied' | 'failed';
  plan?: {
    name: 'Kimi Coding Plan' | 'GLM Coding Plan';
    tiers: Array<{ kind: 'planWindow' | 'planTotal' | 'planTools'; remaining: number; reset?: number }>;
  };
  balances?: string[];
  bonus?: string[];
  contact?: string;
  canCheck: boolean;
  providers?: Array<{ name: string; count: number; needsAuth: boolean }>;
}
export interface CliAccountsSnapshot {
  current: string;
  selected: string;
  rows: CliAccountRow[];
}
