export const STUDENT_ATTRIBUTION = {
  studentName: 'Utkan Salkım',
  studentId: '2024502090',
  university: 'Boğaziçi University',
  course: 'MIS 233.01 Advanced Web Development',
  term: 'Fall 2026',
  projectName: 'QuantBosphorus / EigenDesk',
  shortBadge: 'Developed by Utkan Salkım (2024502090) • Boğaziçi University MIS 233',
} as const;

export type MarketUniverse = 'CRYPTO_MAJORS' | 'BOSPHORUS_MACRO';

export type RegimePreset =
  | 'CALM_EQUILIBRIUM'
  | 'FLASH_CRASH'
  | 'GAMMA_SQUEEZE'
  | 'YIELD_INVERSION';

export type StreamType =
  | 'SURFACE_IV'
  | 'YIELD_CURVE'
  | 'ORDERBOOK_L2'
  | 'MULTI_ASSET_TOPOLOGY'
  | 'MONTECARLO_BACKTEST'
  | 'DERIVATIVES_FLOW';

export type FeedMode = 'AUTO_HYBRID' | 'LIVE_PUBLIC_WS' | 'DETERMINISTIC_SIMULATOR';

export type FeedConnectionStatus =
  | 'LIVE_BINANCE_DERIBIT_WS'
  | 'LIVE_BINANCE_WS_SIM_OPTIONS'
  | 'DETERMINISTIC_QUANT_SIMULATOR'
  | 'CONNECTING';

export interface StressShockState {
  spotShockPct: number; // -30 to +30
  volShockPts: number; // -15 to +40
  rateShiftBps: number; // -200 to +300
  contagionIntensity: number; // 0 to 1
  selectedAsset: string;
  presetRegime: RegimePreset;
  updatedAt: number;
}

export const DEFAULT_SHOCK_STATE: StressShockState = {
  spotShockPct: 0,
  volShockPts: 0,
  rateShiftBps: 0,
  contagionIntensity: 0,
  selectedAsset: 'BTC',
  presetRegime: 'CALM_EQUILIBRIUM',
  updatedAt: 0,
};

export interface OrderBookLevel {
  price: number;
  size: number;
  cumulative: number;
}

export interface TradePrint {
  timestamp: number;
  price: number;
  size: number;
  side: 'BUY' | 'SELL';
  isWhale: boolean;
}

export interface OrderBookSnapshot {
  symbol: string;
  timestamp: number;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  midPrice: number;
  spreadBps: number;
  recentTrades: TradePrint[];
  feedStatus: FeedConnectionStatus;
}

export type SpoofingAnomalyType =
  | 'NORMAL'
  | 'BID_WALL_SPOOF'
  | 'ASK_WALL_SPOOF'
  | 'TOXIC_SWEEP'
  | 'LIQUIDITY_VACUUM';

export interface MicrostructureAiResult {
  midPrice: number;
  microPrice: number;
  microMidDivergenceBps: number;
  spreadBps: number;
  orderBookImbalance: number; // [-1, 1]
  ofi: number;
  predictedTickPressureBps: number;
  vpin: number; // [0, 1]
  isolationAnomalyScore: number; // [0, 1]
  anomalyType: SpoofingAnomalyType;
  bidTotalDepth: number;
  askTotalDepth: number;
  historyToxicity: number[];
}

export interface BlackScholesGreeks {
  price: number;
  delta: number;
  gamma: number;
  vega: number;
  theta: number;
  vanna: number;
  volga: number;
}

export interface SviParams {
  a: number;
  b: number;
  rho: number;
  m: number;
  sigma: number;
}

export interface OptionQuotePoint {
  strike: number;
  moneyness: number; // K / S
  logMoneyness: number; // ln(K / F)
  maturityYears: number;
  maturityLabel: string;
  marketIv: number; // decimal, e.g. 0.55 = 55%
  bidIv: number;
  askIv: number;
  openInterest: number;
}

export interface ArbitrageFlag {
  maturityIndex: number;
  strikeIndex: number;
  maturityLabel: string;
  strike: number;
  moneyness: number;
  marketIv: number;
  sviIv: number;
  residualIvPts: number;
  type: 'BUTTERFLY_ARBITRAGE' | 'CALENDAR_ARBITRAGE' | 'SVI_MISPRICING';
  severity: number; // 0 to 1
}

export interface SviSliceFit {
  maturityYears: number;
  maturityLabel: string;
  params: SviParams;
  rmseIv: number;
  minDurrlemanG: number;
  fittedIvs: number[];
}

export interface EssviParams {
  rho: number; // (-1, 1) spot-vol skew correlation
  eta: number; // > 0 wing slope scale
  gamma: number; // (0, 1) power-law decay exponent
  thetaCurve: number[]; // ATM total variances theta_t = sigma_ATM^2 * T (monotone increasing)
  dThetaDtCurve: number[]; // Analytical PCHIP slopes d(theta_t)/dT >= 0 at each maturity
  maturitiesYears: number[]; // T_0 < T_1 < ... < T_{M-1}
}

export interface StaticArbitrageNode {
  maturityIndex: number;
  strikeIndex: number;
  logMoneyness: number;
  maturityYears: number;
  totalVariance: number;
  durrlemanG: number;
  partialWT: number;
  butterflyViolation: boolean; // g(k) < 0
  calendarViolation: boolean; // partial_w / partial_T < 0
  violationScore: number; // 0 when arbitrage-free, > 0 severity when violated
}

export interface StaticArbitrageGridReport {
  isArbitrageFree: boolean;
  butterflyViolationCount: number;
  calendarViolationCount: number;
  minDurrlemanG: number;
  minPartialWT: number;
  durrlemanGMatrix: number[][];
  partialWTMatrix: number[][];
  violationHeatmapMatrix: number[][]; // 0 = clean, > 0 = violation magnitude for 3D crimson shader
  flaggedNodes: StaticArbitrageNode[];
}

export interface EssviSurfaceResult {
  params: EssviParams;
  essviIvMatrix: number[][]; // [maturityIdx][strikeIdx] decimal IV
  essviTotalVarianceMatrix: number[][]; // w(k, theta_t)
  dupireLocalVolMatrix: number[][]; // sigma_loc(K, T) decimal local vol
  dupireLocalVarianceMatrix: number[][]; // sigma_loc^2(K, T)
  essviArbitrageReport: StaticArbitrageGridReport; // verified on calibrated eSSVI surface (g >= 0, dw/dT >= 0)
  marketArbitrageReport: StaticArbitrageGridReport; // verified on raw/input quote grid (flags g < 0 or dw/dT < 0)
  rmseIv: number;
  wasmAccelerated: boolean;
  computeMicros: number;
}

export interface VolatilitySurfaceData {
  symbol: string;
  spotPrice: number;
  timestamp: number;
  moneynessGrid: number[];
  maturitiesYears: number[];
  maturityLabels: string[];
  rawIvMatrix: number[][]; // [maturityIdx][strikeIdx]
  sviIvMatrix: number[][]; // [maturityIdx][strikeIdx]
  slices: SviSliceFit[];
  arbitrageFlags: ArbitrageFlag[];
  feedStatus: FeedConnectionStatus;
  essvi?: EssviSurfaceResult;
  dupireLocalVolMatrix?: number[][];
  durrlemanGMatrix?: number[][];
  arbitrageHeatmapMatrix?: number[][];
}

export interface YieldCurveSurfaceData {
  timestamp: number;
  tenors: string[];
  tenorYears: number[];
  timeLabels: string[];
  yieldMatrix: number[][]; // [timeIdx][tenorIdx] in percent e.g. 4.25
  spread2s10sBps: number;
  spread3m10yBps: number;
  isInverted: boolean;
  feedStatus: FeedConnectionStatus;
}

export interface GreeksLandscapeData {
  spotPrice: number;
  baseVol: number;
  spotShocksPct: number[];
  volShocksPts: number[];
  pnlMatrix: number[][]; // [volIdx][spotIdx]
  gammaMatrix: number[][];
  vegaMatrix: number[][];
  netDelta: number;
  netGamma: number;
  netVega: number;
}

export interface LobCanyonData {
  timestamp: number;
  priceOffsetsBps: number[];
  timeSlices: string[];
  depthMatrix: number[][]; // [timeIdx][levelIdx], positive = bid, negative = ask magnitude
}

export interface AssetNode3D {
  id: string;
  label: string;
  sector: string;
  x: number;
  y: number;
  z: number;
  volatility: number;
  lastReturnPct: number;
  price: number;
  degreeCentrality: number;
  eigenvectorCentrality: number;
  hrpWeight: number;
}

export interface TopologyEdge {
  sourceIndex: number;
  targetIndex: number;
  source: string;
  target: string;
  correlation: number;
  distance: number;
  isMst: boolean;
}

export type MarketRegimeLabel = 'CALM_DIVERSIFIED' | 'MOMENTUM_TREND' | 'TAIL_CONTAGION';

export interface CorrelationTopologyResult {
  timestamp: number;
  universe: MarketUniverse;
  assets: string[];
  rawCorrelation: number[][];
  denoisedCorrelation: number[][];
  eigenvalues: number[];
  marchenkoPasturLambdaPlus: number;
  signalEigenCount: number;
  absorptionRatio: number; // [0, 1]
  eigenvalueEntropy: number; // [0, 1]
  normalizedMstLength: number;
  regime: MarketRegimeLabel;
  regimeProbabilities: {
    calm: number;
    trend: number;
    crisis: number;
  };
  nodes: AssetNode3D[];
  edges: TopologyEdge[];
  mstEdges: TopologyEdge[];
  feedStatus: FeedConnectionStatus;
}

export type StochasticModelType = 'HESTON' | 'MERTON_JUMP' | 'GBM';

export interface MonteCarloConfig {
  model: StochasticModelType;
  spotPrice: number;
  driftAnnual: number;
  volatilityAnnual: number;
  horizonDays: number;
  steps: number;
  numPaths: number;
  seed?: number;
  // Merton jump params
  jumpIntensity?: number;
  jumpMean?: number;
  jumpVol?: number;
  // Heston stochastic vol params
  hestonKappa?: number;
  hestonTheta?: number;
  hestonXi?: number;
  hestonRho?: number;
}

export interface MonteCarloPercentileStep {
  step: number;
  day: number;
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
}

export interface HistogramBin {
  binCenter: number;
  count: number;
  isTailLoss: boolean;
}

export interface MonteCarloResult {
  model: StochasticModelType;
  spotPrice: number;
  numPaths: number;
  horizonDays: number;
  fanCone: MonteCarloPercentileStep[];
  samplePaths: number[][]; // up to 16 trajectories
  terminalHistogram: HistogramBin[];
  expectedTerminalPrice: number;
  var95Pct: number;
  cvar95Pct: number;
  var99Pct: number;
  cvar99Pct: number;
  probDrawdown10Pct: number;
  computeTimeMs: number;
}

export interface BacktestStrategyMetrics {
  id: 'AI_REGIME_HRP' | 'MOMENTUM_CROSS' | 'MEAN_REVERSION_OU' | 'VOL_BREAKOUT';
  name: string;
  totalReturnPct: number;
  annualizedSharpe: number;
  sortino: number;
  maxDrawdownPct: number;
  calmar: number;
  winRatePct: number;
  equityCurve: number[];
  drawdownCurve: number[];
}

export interface BacktestComparisonResult {
  timestamps: number[];
  strategies: BacktestStrategyMetrics[];
  hrpWeights: Array<{ asset: string; weight: number }>;
  activeRegime: MarketRegimeLabel;
}

export interface QuantRiskTelemetry {
  symbol: string;
  universe: MarketUniverse;
  spotPrice: number;
  regime: MarketRegimeLabel;
  absorptionRatio: number;
  marchenkoPasturRatio: number;
  arbitrageCount: number;
  maxArbitrageResidualPts: number;
  vpin: number;
  ofi: number;
  spoofingScore: number;
  anomalyType: SpoofingAnomalyType;
  yieldSpread2s10sBps: number;
  var95Pct: number;
  cvar99Pct: number;
  topHrpAllocations: Array<{ asset: string; weight: number }>;
  activeShocks: StressShockState;
}

export interface RiskBriefingResult {
  source: 'ZERO_KEY_QUANT_SYNTHESIS' | 'GEMINI_LLM' | 'OPENAI_COMPATIBLE_LLM';
  generatedAt: number;
  headline: string;
  riskScore: number; // 0 - 100
  riskLevel: 'LOW' | 'ELEVATED' | 'HIGH' | 'CRITICAL';
  sections: Array<{ title: string; body: string }>;
  recommendedActions: string[];
  rawMarkdown: string;
}

export interface LlmBriefingConfig {
  provider: 'NONE' | 'GEMINI' | 'OPENAI_COMPATIBLE';
  apiKey?: string;
  endpointUrl?: string;
  modelName?: string;
}

