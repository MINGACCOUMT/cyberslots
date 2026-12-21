import { describe, expect, it } from 'vitest';

import {
  npmGlobalPrefixAsync,
  npmRegistryAsync,
  resetNpmGlobalPrefixCache,
  resetNpmRegistryCache,
} from './cliUpdateDiscovery';

describe('cliUpdateDiscovery async npm helpers', () => {
  it('npmRegistryAsync 单飞复用且返回合法 http(s) URL', async () => {
    resetNpmRegistryCache();
    const [a, b] = await Promise.all([npmRegistryAsync(), npmRegistryAsync()]);
    expect(a).toBe(b);
    expect(a).toMatch(/^https?:\/\//);
  });

  it('npmGlobalPrefixAsync 单飞复用且可重置', async () => {
    resetNpmGlobalPrefixCache();
    const [a, b] = await Promise.all([npmGlobalPrefixAsync(), npmGlobalPrefixAsync()]);
    expect(a).toBe(b);
  });
});
