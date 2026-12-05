import { BusEventWithPayload, EventBus } from '@grafana/data';
import { DEFAULT_SHOCK_STATE, StressShockState } from './types';

export class QuantShockBusEvent extends BusEventWithPayload<StressShockState> {
  static type = 'quantbosphorus-stress-shock';
}

const WINDOW_EVENT_NAME = 'quantbosphorus:stress-shock';

let globalLatestShock: StressShockState = { ...DEFAULT_SHOCK_STATE };

export function getCurrentShockState(): StressShockState {
  return { ...globalLatestShock };
}

/**
 * Broadcasts cross-panel stress shocks & selected asset across BOTH
 * Grafana's EventBus AND a browser window CustomEvent so all 4 panels
 * stay synchronized in real time across every Grafana version.
 */
export function publishQuantShock(
  partial: Partial<StressShockState>,
  eventBus?: EventBus
): StressShockState {
  const next: StressShockState = {
    ...globalLatestShock,
    ...partial,
    updatedAt: Date.now(),
  };
  globalLatestShock = next;

  if (eventBus) {
    try {
      eventBus.publish(new QuantShockBusEvent(next));
    } catch {
      // Ignore if eventBus is mocked or closed
    }
  }

  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent<StressShockState>(WINDOW_EVENT_NAME, { detail: next }));
  }

  return next;
}

export function subscribeQuantShock(
  callback: (state: StressShockState) => void,
  eventBus?: EventBus
): () => void {
  let lastTs = -1;
  const emitOnce = (state: StressShockState) => {
    if (!state || state.updatedAt === lastTs) {
      return;
    }
    lastTs = state.updatedAt;
    globalLatestShock = { ...state };
    callback(state);
  };

  const onWindowEvent = (ev: Event) => {
    const custom = ev as CustomEvent<StressShockState>;
    if (custom.detail) {
      emitOnce(custom.detail);
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener(WINDOW_EVENT_NAME, onWindowEvent);
  }

  let busSub: { unsubscribe: () => void } | null = null;
  if (eventBus) {
    try {
      busSub = eventBus.subscribe(QuantShockBusEvent, (event) => {
        emitOnce(event.payload);
      });
    } catch {
      busSub = null;
    }
  }

  return () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener(WINDOW_EVENT_NAME, onWindowEvent);
    }
    if (busSub) {
      busSub.unsubscribe();
    }
  };
}

