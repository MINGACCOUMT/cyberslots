import { describe, expect, it } from 'vitest';
import { runSelftest, runZLayerGuard } from './z-layer-guard.mjs';

describe('scripts/z-layer-guard.mjs', () => {
  it('passes against the live repository (Z1–Z5)', () => {
    const res = runZLayerGuard();
    expect(res.violations).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.desktopCount).toBeGreaterThan(0);
    expect(res.mobileCount).toBeGreaterThan(0);
  });

  it('proves all negative and positive selftest fixtures behave as expected', () => {
    const res = runSelftest();
    expect(res.failures).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.count).toBeGreaterThanOrEqual(85);
    expect(res.z5Count).toBeGreaterThanOrEqual(30);
  });
});
