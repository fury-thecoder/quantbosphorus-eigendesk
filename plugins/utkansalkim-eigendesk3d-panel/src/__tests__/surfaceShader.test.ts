import { computeSurfaceVertexRgb } from '../components/ThreeSurfaceViewport';

describe('3D surface vertex-color shader overlay modes', () => {
  const run = (extra: Partial<Parameters<typeof computeSurfaceVertexRgb>[0]>): number[] => {
    const out = new Float32Array(3);
    computeSurfaceVertexRgb({
      normHeight: 0.5,
      palette: 'EIGEN_CYAN',
      highlightNegative: false,
      rawValue: 50,
      shaderMode: 'IMPLIED_VOL',
      out,
      offset: 0,
      ...extra,
    });
    return Array.from(out);
  };

  test('Arbitrage heatmap paints crimson on g(k) < 0 and calendar (dw/dT < 0) violations only', () => {
    for (const bad of [{ durrlemanG: -0.4 }, { partialWT: -0.01 }, { violationScore: 0.3 }]) {
      const [r, g, b] = run({ shaderMode: 'ARBITRAGE_HEATMAP', ...bad });
      expect(r).toBeGreaterThan(0.85);
      expect(g).toBeLessThan(0.15);
      expect(b).toBeLessThan(0.2);
    }
    const [r, g, b] = run({ shaderMode: 'ARBITRAGE_HEATMAP', durrlemanG: 0.6, partialWT: 0.2, violationScore: 0 });
    expect(r).toBeLessThan(0.2);
    expect(g).toBeGreaterThan(0.3);
    expect(b).toBeGreaterThan(0.3);
  });

  test('Implied-vol and Dupire local-vol modes produce distinct, in-range colours', () => {
    const iv = run({ shaderMode: 'IMPLIED_VOL' });
    const lv = run({ shaderMode: 'DUPIRE_LOCAL_VOL' });
    expect(iv).not.toEqual(lv);
    for (const v of [...iv, ...lv]) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });
});

