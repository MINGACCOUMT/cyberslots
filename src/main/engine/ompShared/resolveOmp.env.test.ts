import { afterEach, describe, expect, it, vi } from 'vitest';

const origPlatform = process.platform;

function setPlatform(p: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: p, configurable: true });
}

describe('ompSpawnEnv / ompSpawnEnvAsync', () => {
  afterEach(() => {
    setPlatform(origPlatform);
    vi.resetModules();
    vi.doUnmock('node:child_process');
  });

  it('同步 ompSpawnEnv 绝不抛错且返回当前环境副本', async () => {
    const { ompSpawnEnv, resetOmpUserEnvCacheForTest } = await import('./resolveOmp');
    resetOmpUserEnvCacheForTest();
    const env = ompSpawnEnv();
    expect(env).not.toBe(process.env);
    expect(env.PATH).toBe(process.env.PATH);
  });

  it('异步 ompSpawnEnvAsync 返回包含当前进程变量的独立对象', async () => {
    const { ompSpawnEnvAsync, resetOmpUserEnvCacheForTest } = await import('./resolveOmp');
    resetOmpUserEnvCacheForTest();
    const env = await ompSpawnEnvAsync();
    expect(env).not.toBe(process.env);
    expect(env.PATH).toBe(process.env.PATH);
  });

  it('win32 下 spawn 同步抛错不触发 timer TDZ ReferenceError', async () => {
    setPlatform('win32');
    vi.resetModules();
    vi.doMock('node:child_process', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:child_process')>();
      return {
        ...actual,
        spawn: () => {
          throw new Error('spawn blocked by policy');
        },
      };
    });
    const { ompSpawnEnvAsync, resetOmpUserEnvCacheForTest } = await import('./resolveOmp');
    resetOmpUserEnvCacheForTest();
    const env = await ompSpawnEnvAsync();
    expect(env.PATH).toBe(process.env.PATH);
  });
});
