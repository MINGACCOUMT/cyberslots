type ScopedEngine = 'pi' | 'opencode';

// XDG_DATA_HOME and PI_CODING_AGENT_DIR are shared by other tools. Never set them globally.
const isolated: Partial<Record<ScopedEngine, string>> = {};
export function setScopedProfile(engine: ScopedEngine, directory: string): void {
  isolated[engine] = directory;
}
export function scopedProfileEnv(engine: ScopedEngine): NodeJS.ProcessEnv {
  const dir = isolated[engine];
  return dir ? { [engine === 'pi' ? 'PI_CODING_AGENT_DIR' : 'XDG_DATA_HOME']: dir } : {};
}
