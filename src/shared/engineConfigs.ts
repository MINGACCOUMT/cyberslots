import type { AntigravityConfigSnapshot } from './antigravity';
import type { ProbeFreshnessState } from './engineAuth';
import type {
  ClaudeConfigSnapshot,
  CodexConfigSnapshot,
  DshConfigSnapshot,
  KimiConfigSnapshot,
  OmpConfigSnapshot,
  OpencodeConfigSnapshot,
  PiConfigSnapshot,
} from './types';

export interface EngineConfigsSnapshot {
  kimi: KimiConfigSnapshot;
  codex: CodexConfigSnapshot;
  opencode: OpencodeConfigSnapshot;
  omp: OmpConfigSnapshot;
  antigravity: AntigravityConfigSnapshot & { probeState?: ProbeFreshnessState };
  claude: ClaudeConfigSnapshot;
  dsh: DshConfigSnapshot;
  pi: PiConfigSnapshot;
}
