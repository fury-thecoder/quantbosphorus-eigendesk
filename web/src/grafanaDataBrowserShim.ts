/**
 * Minimal browser-only shim for @grafana/data so @quantbosphorus/quant-core compiles
 * into a lean standalone web bundle (~600 KB) suitable for Render's 512 MB Free tier.
 */
export class BusEventWithPayload<T = unknown> {
  static type = 'bus-event';
  readonly type: string;
  readonly payload: T;

  constructor(payload: T) {
    this.type = (this.constructor as typeof BusEventWithPayload).type;
    this.payload = payload;
  }
}

export interface EventBus {
  publish<T extends BusEventWithPayload<any>>(event: T): void;
  subscribe<T extends BusEventWithPayload<any>>(
    typeFilter: { type: string; new (...args: any[]): T },
    handler: (event: T) => void
  ): { unsubscribe: () => void };
}
