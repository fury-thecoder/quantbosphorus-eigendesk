/**
 * EigenDesk / QuantBosphorus — Dual-Mode Adaptive Cockpit Controller (`Execution Mode` Lifecycle)
 *
 * Orchestrates seamless, zero-unmount transitions between:
 *   - Analysis Mode (`executionMode = false`): 60 FPS Three.js WebGL 3D surfaces & LOB depth ladders.
 *   - Combat Mode (`executionMode = true`): Pauses all Three.js `requestAnimationFrame` loops via
 *     `cancelAnimationFrame`, hides WebGL canvases (`display: none`) without unmounting GPU buffers,
 *     and renders ultra-lightweight SVG/CSS combat schematics while Workers keep updating SharedArrayBuffer.
 *
 * Also exposes deterministic Hot-Path & AI Function-Calling controls:
 *   - `toggleExecutionMode()`
 *   - `updateRiskLimits()`
 *   - `setSviThreshold()`
 *   - `deployIcebergOrder()`
 *   - `triggerKillSwitch()` / `resetKillSwitch()`
 */

import { BusEventWithPayload, EventBus } from '@grafana/data';
import {
  beginSeqWrite,
  commitSeqWrite,
  CTRL,
  setSharedExecutionModeBit,
  SharedMarketMemoryViews,
  STATUS_BIT,
  TELEM,
} from './sharedMemoryMap';

export interface ExecutionCockpitState {
  executionMode: boolean; // false = Analysis Mode (60fps 3D), true = Combat Mode (0-GPU)
  sviThresholdPts: number; // SVI arbitrage trigger threshold in vol pts (default 2.5v)
  maxDrawdownUsd: number; // Hard-coded circuit breaker drawdown limit ($)
  vpinCutThreshold: number; // VPIN threshold (0..1) that auto-halves position sizing
  icebergEnabled: boolean; // Passive iceberg slicing toggle
  orderSizeScale: number; // Dynamic sizing multiplier (0.1 .. 2.0)
  killSwitchTripped: boolean;
  killSwitchReason: string;
  activePositionQty: number; // Signed base units (+ long, - short)
  entryPrice: number;
  unrealizedPnlUsd: number;
  realizedPnlUsd: number;
  lastExecLatencyMs: number;
  cancelAllAfterMs: number; // Exchange-side dead-man's switch heartbeat window
  ordersSentWindow: number;
  lastOrderNote: string;
  updatedAt: number;
}

export const DEFAULT_EXECUTION_COCKPIT_STATE: ExecutionCockpitState = {
  executionMode: false,
  sviThresholdPts: 2.5,
  maxDrawdownUsd: 25000,
  vpinCutThreshold: 0.85,
  icebergEnabled: false,
  orderSizeScale: 1.0,
  killSwitchTripped: false,
  killSwitchReason: '',
  activePositionQty: 0,
  entryPrice: 0,
  unrealizedPnlUsd: 0,
  realizedPnlUsd: 0,
  lastExecLatencyMs: 14.2,
  cancelAllAfterMs: 5000,
  ordersSentWindow: 0,
  lastOrderNote: 'STANDBY — Hot-Path Armed',
  updatedAt: 0,
};

export class QuantExecutionModeBusEvent extends BusEventWithPayload<ExecutionCockpitState> {
  static type = 'quantbosphorus-execution-mode';
}

const EXEC_WINDOW_EVENT = 'quantbosphorus:execution-mode';
const MAX_ORDERS_PER_WINDOW = 25;

let currentCockpitState: ExecutionCockpitState = { ...DEFAULT_EXECUTION_COCKPIT_STATE };
let boundSharedMemory: SharedMarketMemoryViews | null = null;
const orderTimestampsMs: number[] = [];

function mirrorStateToSharedMemory(state: ExecutionCockpitState): void {
  if (!boundSharedMemory) return;
  setSharedExecutionModeBit(boundSharedMemory, state.executionMode);
  if (boundSharedMemory.isShared) {
    if (state.killSwitchTripped) {
      Atomics.or(boundSharedMemory.ctrl, CTRL.STATUS_BITS, STATUS_BIT.KILL_SWITCH_TRIPPED);
    } else {
      Atomics.and(boundSharedMemory.ctrl, CTRL.STATUS_BITS, ~STATUS_BIT.KILL_SWITCH_TRIPPED);
    }
  } else {
    if (state.killSwitchTripped) {
      boundSharedMemory.ctrl[CTRL.STATUS_BITS] |= STATUS_BIT.KILL_SWITCH_TRIPPED;
    } else {
      boundSharedMemory.ctrl[CTRL.STATUS_BITS] &= ~STATUS_BIT.KILL_SWITCH_TRIPPED;
    }
  }

  beginSeqWrite(boundSharedMemory);
  boundSharedMemory.telem[TELEM.ACTIVE_POS_QTY] = state.activePositionQty;
  boundSharedMemory.telem[TELEM.UNREALIZED_PNL_USD] = state.unrealizedPnlUsd;
  boundSharedMemory.telem[TELEM.REALIZED_PNL_USD] = state.realizedPnlUsd;
  boundSharedMemory.telem[TELEM.EXEC_LATENCY_MS] = state.lastExecLatencyMs;
  boundSharedMemory.telem[TELEM.SVI_THRESHOLD_PTS] = state.sviThresholdPts;
  boundSharedMemory.telem[TELEM.MAX_DRAWDOWN_LIMIT_USD] = state.maxDrawdownUsd;
  commitSeqWrite(boundSharedMemory);
}

function broadcastCockpitState(
  patch: Partial<ExecutionCockpitState>,
  eventBus?: EventBus
): ExecutionCockpitState {
  const next: ExecutionCockpitState = {
    ...currentCockpitState,
    ...patch,
    updatedAt: Date.now() + Math.random() * 0.001,
  };
  currentCockpitState = next;
  mirrorStateToSharedMemory(next);

  if (eventBus) {
    try {
      eventBus.publish(new QuantExecutionModeBusEvent(next));
    } catch {
      // Ignore mocked or detached Grafana EventBus
    }
  }
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent<ExecutionCockpitState>(EXEC_WINDOW_EVENT, { detail: next }));
  }
  return next;
}

/** Binds the 16 KB SharedArrayBuffer so every cockpit state change syncs atomically into Region 0/1. */
export function bindExecutionSharedMemory(views: SharedMarketMemoryViews | null): void {
  boundSharedMemory = views;
  if (views) {
    mirrorStateToSharedMemory(currentCockpitState);
  }
}

export function getExecutionCockpitState(): ExecutionCockpitState {
  return { ...currentCockpitState };
}

export function subscribeExecutionMode(
  callback: (state: ExecutionCockpitState) => void,
  eventBus?: EventBus
): () => void {
  let lastTs = -1;
  const deliver = (st: ExecutionCockpitState) => {
    if (!st || st.updatedAt === lastTs) return;
    lastTs = st.updatedAt;
    currentCockpitState = { ...st };
    callback(st);
  };

  const onWin = (ev: Event) => {
    const c = ev as CustomEvent<ExecutionCockpitState>;
    if (c.detail) deliver(c.detail);
  };

  if (typeof window !== 'undefined') {
    window.addEventListener(EXEC_WINDOW_EVENT, onWin);
  }

  let sub: { unsubscribe: () => void } | null = null;
  if (eventBus) {
    try {
      sub = eventBus.subscribe(QuantExecutionModeBusEvent, (ev) => deliver(ev.payload));
    } catch {
      sub = null;
    }
  }

  return () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener(EXEC_WINDOW_EVENT, onWin);
    }
    if (sub) sub.unsubscribe();
  };
}

/**
 * Single master switch controlling Dual-Mode Adaptive Cockpit transitions:
 *   OFF -> 60 FPS GPU Analysis Mode (instant hydration from SharedArrayBuffer)
 *   ON  -> 0-GPU Ultra-Low Latency Combat Mode (cancelAnimationFrame + display: none without unmount)
 */
export function toggleExecutionMode(
  enabled?: boolean,
  eventBus?: EventBus
): ExecutionCockpitState {
  const nextFlag = enabled === undefined ? !currentCockpitState.executionMode : Boolean(enabled);
  return broadcastCockpitState(
    {
      executionMode: nextFlag,
      lastOrderNote: nextFlag
        ? 'COMBAT MODE ON — 3D GPU Paused, Dead-Man Switch Armed'
        : 'ANALYSIS MODE ON — 60 FPS WebGL Hydrated from SAB',
    },
    eventBus
  );
}

/** Deterministic tool-call hook for modifying drawdown, VPIN auto-cut, sizing, and dead-man heartbeat. */
export function updateRiskLimits(
  patch: {
    maxDrawdownUsd?: number;
    vpinCutThreshold?: number;
    orderSizeScale?: number;
    icebergEnabled?: boolean;
    cancelAllAfterMs?: number;
  },
  eventBus?: EventBus
): ExecutionCockpitState {
  const clean: Partial<ExecutionCockpitState> = {};
  if (patch.maxDrawdownUsd !== undefined && Number.isFinite(patch.maxDrawdownUsd)) {
    clean.maxDrawdownUsd = Math.max(500, patch.maxDrawdownUsd);
  }
  if (patch.vpinCutThreshold !== undefined && Number.isFinite(patch.vpinCutThreshold)) {
    clean.vpinCutThreshold = Math.max(0.4, Math.min(0.99, patch.vpinCutThreshold));
  }
  if (patch.orderSizeScale !== undefined && Number.isFinite(patch.orderSizeScale)) {
    clean.orderSizeScale = Math.max(0.05, Math.min(2.0, patch.orderSizeScale));
  }
  if (patch.icebergEnabled !== undefined) {
    clean.icebergEnabled = Boolean(patch.icebergEnabled);
  }
  if (patch.cancelAllAfterMs !== undefined && Number.isFinite(patch.cancelAllAfterMs)) {
    clean.cancelAllAfterMs = Math.max(1000, Math.min(60000, patch.cancelAllAfterMs));
  }
  clean.lastOrderNote = `RISK UPDATED (MaxDD=$${(clean.maxDrawdownUsd ?? currentCockpitState.maxDrawdownUsd).toLocaleString()}, Scale=${((clean.orderSizeScale ?? currentCockpitState.orderSizeScale) * 100).toFixed(0)}%)`;
  return broadcastCockpitState(clean, eventBus);
}

/** Deterministic tool-call hook for adjusting the SVI mispricing alert/execution threshold (vol pts). */
export function setSviThreshold(thresholdPts: number, eventBus?: EventBus): ExecutionCockpitState {
  const clamped = Math.max(0.5, Math.min(15.0, thresholdPts));
  return broadcastCockpitState(
    {
      sviThresholdPts: clamped,
      lastOrderNote: `SVI Threshold set to |Δv| > ${clamped.toFixed(1)}v`,
    },
    eventBus
  );
}

export interface IcebergOrderResult {
  accepted: boolean;
  reason: string;
  executedQty: number;
  avgFillPrice: number;
  slices: number;
  latencyMs: number;
  state: ExecutionCockpitState;
}

/**
 * Deterministic passive iceberg slicer with hard-coded circuit breakers:
 *   1. Rejects immediately if Kill Switch is tripped.
 *   2. Enforces 10-second sliding-window order rate limiter.
 *   3. Enforces max drawdown circuit breaker before routing.
 */
export function deployIcebergOrder(
  params: {
    side: 'BUY' | 'SELL';
    totalQty: number;
    clipQty: number;
    refPrice: number;
  },
  eventBus?: EventBus
): IcebergOrderResult {
  const now = Date.now();
  while (orderTimestampsMs.length > 0 && now - orderTimestampsMs[0] > 10000) {
    orderTimestampsMs.shift();
  }

  if (currentCockpitState.killSwitchTripped) {
    return {
      accepted: false,
      reason: `REJECTED: Kill switch tripped (${currentCockpitState.killSwitchReason || 'MANUAL'})`,
      executedQty: 0,
      avgFillPrice: params.refPrice,
      slices: 0,
      latencyMs: 0,
      state: getExecutionCockpitState(),
    };
  }

  if (orderTimestampsMs.length >= MAX_ORDERS_PER_WINDOW) {
    return {
      accepted: false,
      reason: `REJECTED: Order rate limit exceeded (${MAX_ORDERS_PER_WINDOW} orders / 10s)`,
      executedQty: 0,
      avgFillPrice: params.refPrice,
      slices: 0,
      latencyMs: 0,
      state: getExecutionCockpitState(),
    };
  }

  const totalPnl = currentCockpitState.realizedPnlUsd + currentCockpitState.unrealizedPnlUsd;
  if (totalPnl <= -currentCockpitState.maxDrawdownUsd) {
    const tripped = triggerKillSwitch(
      `Max drawdown breached ($${Math.abs(totalPnl).toFixed(0)} >= $${currentCockpitState.maxDrawdownUsd})`,
      eventBus
    );
    return {
      accepted: false,
      reason: tripped.killSwitchReason,
      executedQty: 0,
      avgFillPrice: params.refPrice,
      slices: 0,
      latencyMs: 0,
      state: tripped,
    };
  }

  const scaledQty = Math.max(0.01, params.totalQty * currentCockpitState.orderSizeScale);
  const clip = Math.max(0.01, Math.min(scaledQty, params.clipQty));
  const slices = Math.max(1, Math.ceil(scaledQty / clip));
  // Passive iceberg fill improves slippage vs market sweep (0.6 bps micro-impact)
  const fillPrice = params.refPrice * (params.side === 'BUY' ? 1.00006 : 0.99994);
  const signedDelta = params.side === 'BUY' ? scaledQty : -scaledQty;
  const prevPos = currentCockpitState.activePositionQty;
  const nextPos = prevPos + signedDelta;

  let nextEntry = currentCockpitState.entryPrice;
  let nextRealized = currentCockpitState.realizedPnlUsd;

  if (prevPos === 0 || Math.sign(prevPos) === Math.sign(signedDelta)) {
    const absPrev = Math.abs(prevPos);
    const absNext = Math.abs(nextPos);
    nextEntry = absNext > 1e-9 ? (absPrev * nextEntry + scaledQty * fillPrice) / absNext : fillPrice;
  } else {
    const closed = Math.min(Math.abs(prevPos), scaledQty);
    const dir = Math.sign(prevPos);
    nextRealized += closed * (fillPrice - nextEntry) * dir;
    if (Math.abs(nextPos) > 1e-9 && Math.sign(nextPos) !== dir) {
      nextEntry = fillPrice;
    } else if (Math.abs(nextPos) <= 1e-9) {
      nextEntry = 0;
    }
  }

  orderTimestampsMs.push(now);
  const latencyMs = 11.5 + Math.min(18, slices * 1.4);
  const nextState = broadcastCockpitState(
    {
      icebergEnabled: true,
      activePositionQty: Number(nextPos.toFixed(4)),
      entryPrice: nextEntry,
      realizedPnlUsd: nextRealized,
      unrealizedPnlUsd: (params.refPrice - nextEntry) * nextPos,
      lastExecLatencyMs: latencyMs,
      ordersSentWindow: orderTimestampsMs.length,
      lastOrderNote: `ICEBERG ${params.side} ${scaledQty.toFixed(2)} (${slices} clips @ $${fillPrice.toFixed(1)})`,
    },
    eventBus
  );

  return {
    accepted: true,
    reason: 'ROUTED',
    executedQty: scaledQty,
    avgFillPrice: fillPrice,
    slices,
    latencyMs,
    state: nextState,
  };
}

/** Updates unrealized PnL against the latest mark price and auto-trips Kill Switch on drawdown breach. */
export function markExecutionPositionToMarket(
  markPrice: number,
  eventBus?: EventBus
): ExecutionCockpitState {
  if (!(markPrice > 0) || Math.abs(currentCockpitState.activePositionQty) < 1e-9) {
    return currentCockpitState;
  }
  const uPnl = (markPrice - currentCockpitState.entryPrice) * currentCockpitState.activePositionQty;
  const totalPnl = currentCockpitState.realizedPnlUsd + uPnl;
  if (totalPnl <= -currentCockpitState.maxDrawdownUsd && !currentCockpitState.killSwitchTripped) {
    return triggerKillSwitch(`Drawdown limit hit ($${Math.abs(totalPnl).toFixed(0)})`, eventBus);
  }
  currentCockpitState = { ...currentCockpitState, unrealizedPnlUsd: uPnl };
  mirrorStateToSharedMemory(currentCockpitState);
  return currentCockpitState;
}

/** Emergency Kill Switch: cancels open slices, flattens active position, and locks order routing. */
export function triggerKillSwitch(
  reason = 'MANUAL_KILL_SWITCH',
  eventBus?: EventBus
): ExecutionCockpitState {
  const flatRealized = currentCockpitState.realizedPnlUsd + currentCockpitState.unrealizedPnlUsd;
  return broadcastCockpitState(
    {
      killSwitchTripped: true,
      killSwitchReason: reason,
      activePositionQty: 0,
      entryPrice: 0,
      unrealizedPnlUsd: 0,
      realizedPnlUsd: flatRealized,
      lastOrderNote: `KILL SWITCH TRIPPED — ${reason} (cancelAllAfter sent)`,
    },
    eventBus
  );
}

/** Re-arms execution routing after operator review. */
export function resetKillSwitch(eventBus?: EventBus): ExecutionCockpitState {
  orderTimestampsMs.length = 0;
  return broadcastCockpitState(
    {
      killSwitchTripped: false,
      killSwitchReason: '',
      ordersSentWindow: 0,
      lastOrderNote: 'KILL SWITCH CLEARED — Execution Re-Armed',
    },
    eventBus
  );
}

