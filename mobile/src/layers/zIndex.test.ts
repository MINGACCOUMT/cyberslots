import { describe, expect, it } from 'vitest';
import { MOBILE_Z, MOBILE_Z_CLASS, type MobileZBand } from './zIndex';

describe('mobile MOBILE_Z single source of truth', () => {
  it('maintains strictly increasing numeric z-index order across bands', () => {
    const ordered: MobileZBand[] = ['sticky', 'header', 'inlineBackdrop', 'sheet', 'highSheet', 'confirm'];
    for (let i = 1; i < ordered.length; i += 1) {
      const prev = ordered[i - 1]!;
      const cur = ordered[i]!;
      expect(MOBILE_Z[cur], `${cur} must be > ${prev}`).toBeGreaterThan(MOBILE_Z[prev]);
    }
  });

  it('keeps MOBILE_Z_CLASS strictly synchronized with MOBILE_Z numbers', () => {
    for (const [band, num] of Object.entries(MOBILE_Z) as Array<[MobileZBand, number]>) {
      const cls = MOBILE_Z_CLASS[band];
      const match = /^z-(?:\[(\d+)\]|(\d+))$/.exec(cls);
      expect(match, `${band} class ${cls} must be valid Tailwind z utility`).not.toBeNull();
      const parsed = Number(match![1] ?? match![2]);
      expect(parsed, `${band} class ${cls} must match numeric ${num}`).toBe(num);
    }
  });
});
