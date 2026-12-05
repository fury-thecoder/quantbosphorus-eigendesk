/**
 * Gamma Exposure (GEX) Calculator for the Deribit options chain.
 *
 * Net market-maker gamma per strike (USD of delta the dealers must trade per 1% spot move):
 *
 *     GEX_i(S) = -f_i * Gamma_i(S) * OI_i * multiplier * S^2 * 0.01
 *
 * where f_i in [-1, 1] is the customer net-buy fraction of contract i (dealers hold the opposite
 * side).  Default positioning model: customers net long calls (f = +1) and net short puts (f = -1),
 * i.e. dealers are net short calls / net long puts.  The trade-direction-inference model blends this
 * prior with the observed taker flow of each instrument.
 *
 * Outputs the Zero-Gamma flip level (where total GEX(S) changes sign), positive-GEX pinning zones,
 * negative-GEX volatility-acceleration zones and gamma-squeeze trigger levels.
 */

import { normalPdf } from './blackScholesSvi';

export interface OptionContractQuote {
  instrumentName: string;
  strike: number;
  expiryMs: number;
  type: 'call' | 'put';
  markIv: number; // decimal
  openInterest: number; // contracts (underlying units)
  underlyingPrice: number;
  signedFlowRatio?: number; // (taker buy - taker sell) / total in [-1, 1]
  tradeCount?: number;
}

export type DealerPositioningModel = 'SHORT_CALLS_LONG_PUTS' | 'TRADE_DIRECTION_INFERENCE';

export interface GexInput {
  spot: number;
  nowMs: number;
  contracts: OptionContractQuote[];
  model?: DealerPositioningModel;
  contractMultiplier?: number;
  maxDaysToExpiry?: number;
}

export interface GexStrikeRow {
  strike: number;
  distancePct: number;
  callOpenInterest: number;
  putOpenInterest: number;
  callGexUsd: number;
  putGexUsd: number;
  netGexUsd: number;
}

export interface GexZone {
  kind: 'PINNING' | 'ACCELERATION';
  lowStrike: number;
  highStrike: number;
  peakStrike: number;
  netGexUsd: number;
  strength: number; // 0..1 (share of gross |GEX|)
}

export interface GexResult {
  spot: number;
  model: DealerPositioningModel;
  contractCount: number;
  totalNetGexUsd: number; // USD per 1% move, at spot
  grossGexUsd: number;
  gexRatio: number; // net / gross in [-1, 1]
  regime: 'POSITIVE_GAMMA_PINNING' | 'NEGATIVE_GAMMA_ACCELERATION';
  zeroGammaLevel: number | null;
  zeroGammaDistancePct: number | null;
  allFlipLevels: number[];
  pinningZones: GexZone[];
  accelerationZones: GexZone[];
  callWall: number | null;
  putWall: number | null;
  maxPinStrike: number | null;
  squeeze: {
    upsideTriggerLevel: number | null;
    downsideTriggerLevel: number | null;
    upsideIntensity: number;
    downsideIntensity: number;
    risk: 'UPSIDE_GAMMA_SQUEEZE' | 'DOWNSIDE_VOL_ACCELERATION' | 'BOTH_SIDES' | 'NONE';
  };
  strikes: GexStrikeRow[];
  curveSpots: number[];
  curveTotalGex: number[];
}

const YEAR_MS = 365 * 86400000;
const CURVE_POINTS = 121;
const CURVE_HALF_RANGE = 0.2;

function customerNetBuy(c: OptionContractQuote, model: DealerPositioningModel): number {
  const prior = c.type === 'call' ? 1 : -1;
  if (model === 'SHORT_CALLS_LONG_PUTS') return prior;
  const obs = c.signedFlowRatio ?? prior;
  const n = c.tradeCount ?? 0;
  const w = n / (n + 25);
  return Math.max(-1, Math.min(1, (1 - w) * prior + w * obs));
}

function mergeZones(
  rows: GexStrikeRow[],
  qualifies: (r: GexStrikeRow) => boolean,
  kind: 'PINNING' | 'ACCELERATION',
  gross: number
): GexZone[] {
  const zones: GexZone[] = [];
  let cur: GexStrikeRow[] = [];
  const flush = (): void => {
    if (cur.length === 0) return;
    let peak = cur[0];
    let total = 0;
    for (const r of cur) {
      total += r.netGexUsd;
      if (Math.abs(r.netGexUsd) > Math.abs(peak.netGexUsd)) peak = r;
    }
    zones.push({
      kind,
      lowStrike: cur[0].strike,
      highStrike: cur[cur.length - 1].strike,
      peakStrike: peak.strike,
      netGexUsd: total,
      strength: Math.min(1, Math.abs(total) / Math.max(1, gross)),
    });
    cur = [];
  };
  for (const r of rows) {
    if (qualifies(r)) cur.push(r);
    else flush();
  }
  flush();
  return zones.sort((a, b) => Math.abs(b.netGexUsd) - Math.abs(a.netGexUsd)).slice(0, 5);
}

export function computeGammaExposure(input: GexInput): GexResult {
  const model: DealerPositioningModel = input.model ?? 'SHORT_CALLS_LONG_PUTS';
  const mult = input.contractMultiplier ?? 1;
  const maxDays = input.maxDaysToExpiry ?? 120;
  const S0 = input.spot;

  const K: number[] = [];
  const T: number[] = [];
  const IV: number[] = [];
  const COEF: number[] = [];
  const OI: number[] = [];
  const TYPE: Array<'call' | 'put'> = [];

  for (const c of input.contracts) {
    if (!(c.openInterest > 0) || !(c.markIv > 0.05) || !(c.strike > 0)) continue;
    const years = Math.max((c.expiryMs - input.nowMs) / YEAR_MS, 0.25 / 365);
    if (years * 365 > maxDays) continue;
    if (c.strike < 0.4 * S0 || c.strike > 2.5 * S0) continue;
    const f = customerNetBuy(c, model);
    K.push(c.strike);
    T.push(years);
    IV.push(c.markIv);
    OI.push(c.openInterest);
    TYPE.push(c.type);
    COEF.push(-f * c.openInterest * mult * 0.01);
  }
  const n = K.length;

  const gammaTimesS2 = (S: number, i: number): number => {
    const v = IV[i];
    const sq = Math.sqrt(T[i]);
    const d1 = (Math.log(S / K[i]) + 0.5 * v * v * T[i]) / (v * sq);
    return (normalPdf(d1) * S) / (v * sq); // gamma * S^2
  };

  // Per-strike aggregation at spot.
  const byStrike = new Map<number, GexStrikeRow>();
  for (let i = 0; i < n; i++) {
    const gex = COEF[i] * gammaTimesS2(S0, i);
    let row = byStrike.get(K[i]);
    if (!row) {
      row = {
        strike: K[i],
        distancePct: ((K[i] - S0) / S0) * 100,
        callOpenInterest: 0,
        putOpenInterest: 0,
        callGexUsd: 0,
        putGexUsd: 0,
        netGexUsd: 0,
      };
      byStrike.set(K[i], row);
    }
    if (TYPE[i] === 'call') {
      row.callOpenInterest += OI[i];
      row.callGexUsd += gex;
    } else {
      row.putOpenInterest += OI[i];
      row.putGexUsd += gex;
    }
    row.netGexUsd += gex;
  }
  const strikes = [...byStrike.values()]
    .filter((r) => Math.abs(r.distancePct) <= 40)
    .sort((a, b) => a.strike - b.strike);

  let total = 0;
  let gross = 0;
  for (const r of strikes) {
    total += r.netGexUsd;
    gross += Math.abs(r.netGexUsd);
  }

  // Total GEX curve over a +/-20% spot grid (fixed IVs / sticky strike).
  const curveSpots: number[] = [];
  const curveTotal: number[] = [];
  for (let g = 0; g < CURVE_POINTS; g++) {
    const x = -CURVE_HALF_RANGE + (2 * CURVE_HALF_RANGE * g) / (CURVE_POINTS - 1);
    const S = S0 * (1 + x);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += COEF[i] * gammaTimesS2(S, i);
    curveSpots.push(S);
    curveTotal.push(sum);
  }

  // Zero-gamma flip levels (sign changes), nearest to spot first.
  const flips: number[] = [];
  for (let g = 1; g < CURVE_POINTS; g++) {
    const a = curveTotal[g - 1];
    const b = curveTotal[g];
    if ((a < 0 && b >= 0) || (a >= 0 && b < 0)) {
      const t = a / (a - b);
      flips.push(curveSpots[g - 1] + t * (curveSpots[g] - curveSpots[g - 1]));
    }
  }
  flips.sort((a, b) => Math.abs(a - S0) - Math.abs(b - S0));
  const zeroGamma = flips.length > 0 ? flips[0] : null;

  const mid = Math.floor(CURVE_POINTS / 2);
  const nearRows = strikes.filter((r) => Math.abs(r.distancePct) <= 25);
  const maxPos = nearRows.reduce((m, r) => Math.max(m, r.netGexUsd), 0);
  const maxNeg = nearRows.reduce((m, r) => Math.min(m, r.netGexUsd), 0);
  const pinning = mergeZones(nearRows, (r) => r.netGexUsd > 0 && r.netGexUsd >= 0.55 * maxPos, 'PINNING', gross);
  const accel = mergeZones(nearRows, (r) => r.netGexUsd < 0 && r.netGexUsd <= 0.55 * maxNeg, 'ACCELERATION', gross);

  let callWall: number | null = null;
  let putWall: number | null = null;
  let bestCall = 0;
  let bestPut = 0;
  for (const r of strikes) {
    if (r.strike > S0 && Math.abs(r.callGexUsd) > bestCall) {
      bestCall = Math.abs(r.callGexUsd);
      callWall = r.strike;
    }
    if (r.strike < S0 && Math.abs(r.putGexUsd) > bestPut) {
      bestPut = Math.abs(r.putGexUsd);
      putWall = r.strike;
    }
  }
  const maxPinStrike = nearRows.reduce<GexStrikeRow | null>(
    (best, r) => (r.netGexUsd > 0 && (!best || r.netGexUsd > best.netGexUsd) ? r : best),
    null
  )?.strike ?? null;

  // Gamma-squeeze triggers: first price level where total GEX turns negative moving away from spot.
  let upTrigger: number | null = null;
  let downTrigger: number | null = null;
  if (curveTotal[mid] < 0) {
    upTrigger = S0;
    downTrigger = S0;
  } else {
    for (let g = mid + 1; g < CURVE_POINTS; g++) {
      if (curveTotal[g] < 0) {
        const t = curveTotal[g - 1] / (curveTotal[g - 1] - curveTotal[g]);
        upTrigger = curveSpots[g - 1] + t * (curveSpots[g] - curveSpots[g - 1]);
        break;
      }
    }
    for (let g = mid - 1; g >= 0; g--) {
      if (curveTotal[g] < 0) {
        const t = curveTotal[g + 1] / (curveTotal[g + 1] - curveTotal[g]);
        downTrigger = curveSpots[g + 1] + t * (curveSpots[g] - curveSpots[g + 1]);
        break;
      }
    }
  }
  const depth = (from: number, to: number): number => {
    let m = 0;
    for (let g = from; g < to; g++) m = Math.min(m, curveTotal[g]);
    return Math.min(1, Math.abs(m) / Math.max(1, 0.35 * gross));
  };
  const upIntensity = upTrigger !== null ? depth(mid, CURVE_POINTS) : 0;
  const downIntensity = downTrigger !== null ? depth(0, mid + 1) : 0;
  const upNear = upTrigger !== null && (upTrigger - S0) / S0 <= 0.08;
  const downNear = downTrigger !== null && (S0 - downTrigger) / S0 <= 0.08;

  return {
    spot: S0,
    model,
    contractCount: n,
    totalNetGexUsd: curveTotal[mid],
    grossGexUsd: gross,
    gexRatio: gross > 0 ? curveTotal[mid] / gross : 0,
    regime: curveTotal[mid] >= 0 ? 'POSITIVE_GAMMA_PINNING' : 'NEGATIVE_GAMMA_ACCELERATION',
    zeroGammaLevel: zeroGamma,
    zeroGammaDistancePct: zeroGamma !== null ? ((zeroGamma - S0) / S0) * 100 : null,
    allFlipLevels: flips,
    pinningZones: pinning,
    accelerationZones: accel,
    callWall,
    putWall,
    maxPinStrike,
    squeeze: {
      upsideTriggerLevel: upTrigger,
      downsideTriggerLevel: downTrigger,
      upsideIntensity: upIntensity,
      downsideIntensity: downIntensity,
      risk: upNear && downNear ? 'BOTH_SIDES' : upNear ? 'UPSIDE_GAMMA_SQUEEZE' : downNear ? 'DOWNSIDE_VOL_ACCELERATION' : 'NONE',
    },
    strikes,
    curveSpots,
    curveTotalGex: curveTotal,
  };
}

/** Parse a Deribit option instrument name such as `BTC-27DEC26-100000-C`. */
export function parseDeribitOption(
  instrumentName: string
): { strike: number; expiryMs: number; type: 'call' | 'put' } | null {
  const parts = instrumentName.split('-');
  if (parts.length < 4) return null;
  const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(parts[1]);
  if (!m) return null;
  const months: Record<string, number> = {
    JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
  };
  const month = months[m[2]];
  const strike = Number(parts[2]);
  if (month === undefined || !strike) return null;
  return {
    strike,
    expiryMs: Date.UTC(2000 + parseInt(m[3], 10), month, parseInt(m[1], 10), 8, 0, 0),
    type: parts[3] === 'P' ? 'put' : 'call',
  };
}

