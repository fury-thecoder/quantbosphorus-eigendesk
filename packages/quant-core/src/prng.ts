/**
 * Deterministic PRNG (Mulberry32), Box-Muller Normal Sampler, and
 * Regularized Cholesky Decomposition for Correlated Quantitative Simulations.
 */

export class SeededRNG {
  private state: number;

  constructor(seed = 2024502090) {
    this.state = seed >>> 0;
  }

  /** Uniform random number in [0, 1) */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Standard Normal N(0, 1) via Box-Muller transform */
  nextNormal(): number {
    const u1 = Math.max(1e-12, this.next());
    const u2 = this.next();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }

  /** Poisson random variable for Merton Jump-Diffusion */
  nextPoisson(lambda: number): number {
    if (lambda <= 0) {
      return 0;
    }
    const L = Math.exp(-lambda);
    let k = 0;
    let p = 1.0;
    do {
      k++;
      p *= this.next();
    } while (p > L && k < 50);
    return k - 1;
  }
}

/**
 * Lower-triangular Cholesky factor L such that L * L^T ≈ matrix.
 * Applies tiny diagonal ridge jitter if needed to guarantee positive-definiteness.
 */
export function choleskyDecompose(matrix: number[][]): number[][] {
  const n = matrix.length;
  const L: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));

  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = 0;
      for (let k = 0; k < j; k++) {
        sum += L[i][k] * L[j][k];
      }
      if (i === j) {
        const diag = matrix[i][i] - sum;
        L[i][j] = Math.sqrt(Math.max(1e-8, diag));
      } else {
        const denom = L[j][j] > 1e-8 ? L[j][j] : 1e-8;
        L[i][j] = (matrix[i][j] - sum) / denom;
      }
    }
  }
  return L;
}

