import { expect, it } from 'vitest';
import { setScopedProfile } from '../../providers/cliProfileEnv';
import { piAgentDir, piSpawnEnv } from './resolvePi';

it('Pi probe and launch use the same private agent directory without changing OMP', () => {
  const before = process.env.PI_CODING_AGENT_DIR;
  setScopedProfile('pi', '/account');
  try {
    expect(piAgentDir()).toBe('/account');
    expect(piSpawnEnv().PI_CODING_AGENT_DIR).toBe('/account');
    expect(process.env.PI_CODING_AGENT_DIR).toBe(before);
  } finally {
    setScopedProfile('pi', '');
  }
});
